import { createHash, generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { extract as tarExtract } from 'tar-stream';

/** One entry of a commit's tree, as GitHub's Git Trees API lists it. */
interface FakeTreeEntry {
  path: string;
  mode: string;
  type: 'blob' | 'tree';
  sha: string;
  size?: number;
}

/** A commit's tree, worked out from the snapshot the fake serves for it. */
interface FakeTree {
  entries: FakeTreeEntry[];
  blobs: Map<string, Buffer>;
}

function blobSha(content: Buffer): string {
  return createHash('sha1')
    .update(`blob ${String(content.length)}\0`)
    .update(content)
    .digest('hex');
}

/**
 * Reads a test snapshot (as `buildArchive` makes it) into the tree GitHub would list for
 * the same commit: files, symbolic links and the directories that hold them.
 */
async function treeOf(archive: Buffer): Promise<FakeTree> {
  const extract = tarExtract();
  const entries: FakeTreeEntry[] = [];
  const blobs = new Map<string, Buffer>();
  const directories = new Set<string>();
  extract.end(gunzipSync(archive));
  for await (const entry of extract) {
    const { name, type, linkname } = entry.header;
    const chunks: Buffer[] = [];
    for await (const chunk of entry as AsyncIterable<Buffer>) {
      chunks.push(chunk);
    }
    const path = name.split('/').slice(1).join('/').replace(/\/$/, '');
    if (path === '' || (type !== 'file' && type !== 'symlink')) {
      continue;
    }
    const content =
      type === 'symlink' ? Buffer.from(linkname ?? '', 'utf8') : Buffer.concat(chunks);
    const sha = blobSha(content);
    blobs.set(sha, content);
    entries.push({
      path,
      mode: type === 'symlink' ? '120000' : '100644',
      type: 'blob',
      sha,
      size: content.length,
    });
    const segments = path.split('/');
    for (let depth = 1; depth < segments.length; depth += 1) {
      directories.add(segments.slice(0, depth).join('/'));
    }
  }
  for (const directory of directories) {
    entries.push({
      path: directory,
      mode: '040000',
      type: 'tree',
      sha: blobSha(Buffer.from(directory)),
    });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { entries, blobs };
}

export const FAKE_CLIENT_ID = 'Iv23liFakeClientId';
export const FAKE_CLIENT_SECRET = 'fake-client-secret-0123456789abcdef';
export const FAKE_APP_SLUG = 'codeatlas-test';

/** Generated per test process; the fake checks app JWTs against the public half. */
const appKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });

/**
 * The app's private key the way it is configured: the PEM file GitHub lets you download
 * (PKCS#1, "BEGIN RSA PRIVATE KEY"), base64-encoded.
 */
export const FAKE_APP_PRIVATE_KEY = Buffer.from(
  appKeys.privateKey.export({ type: 'pkcs1', format: 'pem' }),
).toString('base64');

export interface FakeGithubUser {
  id: number;
  login: string;
  name: string | null;
  avatar_url: string;
}

export const OCTOCAT: FakeGithubUser = {
  id: 583_231,
  login: 'octocat',
  name: 'The Octocat',
  avatar_url: 'https://avatars.githubusercontent.com/u/583231?v=4',
};

export const HUBOT: FakeGithubUser = {
  id: 480_938,
  login: 'hubot',
  name: null,
  avatar_url: 'https://avatars.githubusercontent.com/u/480938?v=4',
};

export interface FakeRepository {
  id: number;
  name: string;
  full_name: string;
  owner: { login: string };
  private: boolean;
  description: string | null;
  default_branch: string;
  language: string | null;
  html_url: string;
  /** Not part of GitHub's answer; used by the branch endpoint. */
  branches: string[];
  /** Not part of GitHub's answer: the commit each branch points at. */
  heads: Record<string, string>;
  /** Not part of GitHub's answer: the tar.gz snapshot of each commit, by SHA. */
  archives: Record<string, Buffer>;
}

export interface FakeInstallation {
  id: number;
  account: { login: string; id: number; type: string };
  repository_selection: 'all' | 'selected';
  suspended_at: string | null;
  html_url: string;
  app_slug: string;
}

interface PendingCode {
  user: FakeGithubUser;
  codeChallenge: string;
  redirectUri: string;
}

type Failure = 'network' | 'server-error' | 'rate-limit' | null;
/** Ways the snapshot download (not the API) can go wrong. */
type DownloadFailure = 'network' | 'server-error' | 'cut-short' | null;

function randomSha(): string {
  return randomBytes(20).toString('hex');
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

function notFound(): Response {
  return json(404, { message: 'Not Found' });
}

function badCredentials(): Response {
  return json(401, { message: 'Bad credentials' });
}

/** The repository as GitHub would serialize it (without the fake's own bookkeeping). */
function publicFields(repository: FakeRepository) {
  return {
    id: repository.id,
    name: repository.name,
    full_name: repository.full_name,
    owner: repository.owner,
    private: repository.private,
    description: repository.description,
    default_branch: repository.default_branch,
    language: repository.language,
    html_url: repository.html_url,
  };
}

function paginate<T>(items: readonly T[], url: URL): T[] {
  const perPage = Math.min(Number(url.searchParams.get('per_page') ?? '30'), 100);
  const page = Number(url.searchParams.get('page') ?? '1');
  return items.slice((page - 1) * perPage, page * perPage);
}

/**
 * An in-memory stand-in for the parts of GitHub that CodeAtlas talks to: the OAuth token
 * endpoint (code exchange with PKCE, single-use refresh tokens), `GET /user`, the
 * installation and repository listings a user token can read, repository and branch
 * lookups, and installation access tokens issued against an app JWT.
 *
 * It enforces what GitHub enforces, so a flow that passes here would not be rejected by
 * the real service for a reason these tests could have caught. In particular a user token
 * sees a private repository only when the user has access to it **and** the app is
 * installed on it, and the installation lists show only what the user can reach.
 */
export function createFakeGithub() {
  const codes = new Map<string, PendingCode>();
  const accessTokens = new Map<string, FakeGithubUser>();
  const refreshTokens = new Map<string, FakeGithubUser>();
  const installationTokens = new Map<string, number>();

  const repositories = new Map<number, FakeRepository>();
  const installations = new Map<number, FakeInstallation>();
  /** Installation ID → IDs of the repositories it covers. */
  const installed = new Map<number, Set<number>>();
  /** User ID → IDs of repositories the user has explicit access to. */
  const grants = new Map<number, Set<number>>();

  let failure: Failure = null;
  let downloadFailure: DownloadFailure = null;
  /** One-time download links handed out by the tarball endpoint: token → snapshot. */
  const downloads = new Map<string, Buffer | null>();
  let tokenDelayMs = 0;
  let nextRepositoryId = 1_296_269;
  let nextInstallationId = 60_000_001;

  const calls = {
    exchange: 0,
    refresh: 0,
    user: 0,
    installations: 0,
    installationRepositories: 0,
    repository: 0,
    branch: 0,
    installationToken: 0,
    tarball: 0,
    download: 0,
    commit: 0,
    tree: 0,
    blob: 0,
  };
  /** Trees worked out from snapshots, by commit SHA. */
  const trees = new Map<string, Promise<FakeTree>>();
  /** Commit SHA by the SHA of its tree. */
  const commitByTree = new Map<string, string>();
  let truncateTrees = false;
  let corruptBlobs = false;

  function treeShaOf(commitSha: string): string {
    const sha = createHash('sha1').update(`tree of ${commitSha}`).digest('hex');
    commitByTree.set(sha, commitSha);
    return sha;
  }

  function loadTree(repository: FakeRepository, commitSha: string): Promise<FakeTree> | null {
    const archive = repository.archives[commitSha];
    if (archive === undefined) {
      return null;
    }
    let tree = trees.get(commitSha);
    if (tree === undefined) {
      tree = treeOf(archive);
      trees.set(commitSha, tree);
    }
    return tree;
  }
  /** Every token ever issued, so tests can assert none of them leaked. */
  const issuedTokens: string[] = [];
  /** Claims of every app JWT that passed verification. */
  const appJwts: { iss: string; iat: number; exp: number }[] = [];

  function issue(user: FakeGithubUser) {
    const accessToken = `ghu_${randomBytes(18).toString('hex')}`;
    const refreshToken = `ghr_${randomBytes(38).toString('hex')}`;
    accessTokens.set(accessToken, user);
    refreshTokens.set(refreshToken, user);
    issuedTokens.push(accessToken, refreshToken);
    return {
      access_token: accessToken,
      expires_in: 28_800,
      refresh_token: refreshToken,
      refresh_token_expires_in: 15_897_600,
      scope: '',
      token_type: 'bearer',
    };
  }

  async function handleToken(init: RequestInit | undefined): Promise<Response> {
    if (tokenDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, tokenDelayMs));
    }
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
      string,
      string | undefined
    >;

    if (body['client_id'] !== FAKE_CLIENT_ID || body['client_secret'] !== FAKE_CLIENT_SECRET) {
      return json(200, { error: 'incorrect_client_credentials' });
    }

    if (body['grant_type'] === 'refresh_token') {
      calls.refresh += 1;
      const token = body['refresh_token'] ?? '';
      const user = refreshTokens.get(token);
      if (!user) {
        return json(200, { error: 'bad_refresh_token' });
      }
      // Single use: the refresh token and the access tokens it belonged to stop working.
      refreshTokens.delete(token);
      for (const [accessToken, owner] of accessTokens) {
        if (owner === user) {
          accessTokens.delete(accessToken);
        }
      }
      return json(200, issue(user));
    }

    calls.exchange += 1;
    const code = body['code'] ?? '';
    const pending = codes.get(code);
    codes.delete(code);
    if (!pending) {
      return json(200, { error: 'bad_verification_code' });
    }
    if (body['redirect_uri'] !== pending.redirectUri) {
      return json(200, { error: 'redirect_uri_mismatch' });
    }
    const challenge = createHash('sha256')
      .update(body['code_verifier'] ?? '')
      .digest('base64url');
    if (challenge !== pending.codeChallenge) {
      return json(200, { error: 'bad_verification_code' });
    }
    return json(200, issue(pending.user));
  }

  function bearer(request: Request): string {
    return (request.headers.get('authorization') ?? '').replace(/^(token|bearer)\s+/i, '');
  }

  function hasExplicitAccess(user: FakeGithubUser, repository: FakeRepository): boolean {
    return (
      repository.owner.login === user.login || (grants.get(user.id)?.has(repository.id) ?? false)
    );
  }

  function isInstalledOn(repository: FakeRepository): boolean {
    return [...installed.values()].some((ids) => ids.has(repository.id));
  }

  /** What a GitHub App user token may read: public, or accessible to the user and the app. */
  function userCanRead(user: FakeGithubUser, repository: FakeRepository): boolean {
    return (
      !repository.private || (hasExplicitAccess(user, repository) && isInstalledOn(repository))
    );
  }

  function repositoriesOf(installationId: number): FakeRepository[] {
    return [...(installed.get(installationId) ?? [])]
      .map((id) => repositories.get(id))
      .filter((repository) => repository !== undefined);
  }

  function installationRepositoriesFor(
    user: FakeGithubUser,
    installationId: number,
  ): FakeRepository[] {
    return repositoriesOf(installationId).filter((repository) =>
      hasExplicitAccess(user, repository),
    );
  }

  /** Checks an app JWT the way GitHub does: RS256, signed by the app, issued by it, short-lived. */
  function verifyAppJwt(token: string): boolean {
    const [header, payload, signature] = token.split('.');
    if (header === undefined || payload === undefined || signature === undefined) {
      return false;
    }
    try {
      const { alg } = JSON.parse(Buffer.from(header, 'base64url').toString()) as { alg?: string };
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as {
        iss?: unknown;
        iat?: unknown;
        exp?: unknown;
      };
      const now = Math.floor(Date.now() / 1000);
      const valid =
        alg === 'RS256' &&
        verify(
          'RSA-SHA256',
          Buffer.from(`${header}.${payload}`),
          appKeys.publicKey,
          Buffer.from(signature, 'base64url'),
        ) &&
        claims.iss === FAKE_CLIENT_ID &&
        typeof claims.iat === 'number' &&
        typeof claims.exp === 'number' &&
        claims.iat <= now &&
        claims.exp > now &&
        claims.exp <= now + 600;
      if (valid) {
        appJwts.push({ iss: FAKE_CLIENT_ID, iat: claims.iat as number, exp: claims.exp as number });
      }
      return valid;
    } catch {
      return false;
    }
  }

  async function handleApi(request: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    const token = bearer(request);
    const method = request.method;

    const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (mint && method === 'POST') {
      calls.installationToken += 1;
      if (!verifyAppJwt(token)) {
        return json(401, { message: 'A JSON web token could not be decoded' });
      }
      const installationId = Number(mint[1]);
      if (!installations.has(installationId)) {
        return notFound();
      }
      // Longer than the classic 40 characters, like GitHub's newer token format.
      const issued = `ghs_${randomBytes(60).toString('hex')}`;
      installationTokens.set(issued, installationId);
      issuedTokens.push(issued);
      return json(201, {
        token: issued,
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        permissions: { contents: 'read', metadata: 'read', pull_requests: 'read' },
        repository_selection: installations.get(installationId)?.repository_selection,
      });
    }

    if (path === '/installation/repositories' && method === 'GET') {
      const installationId = installationTokens.get(token);
      if (installationId === undefined || !installations.has(installationId)) {
        return badCredentials();
      }
      const all = repositoriesOf(installationId);
      return json(200, {
        total_count: all.length,
        repositories: paginate(all, url).map(publicFields),
      });
    }

    // Everything below is called with a user token.
    const user = accessTokens.get(token);

    if (path === '/user' && method === 'GET') {
      calls.user += 1;
      return user ? json(200, user) : badCredentials();
    }

    if (path === '/user/installations' && method === 'GET') {
      calls.installations += 1;
      if (!user) {
        return badCredentials();
      }
      const visible = [...installations.values()].filter(
        (installation) => installationRepositoriesFor(user, installation.id).length > 0,
      );
      return json(200, { total_count: visible.length, installations: paginate(visible, url) });
    }

    const listing = /^\/user\/installations\/(\d+)\/repositories$/.exec(path);
    if (listing && method === 'GET') {
      calls.installationRepositories += 1;
      if (!user) {
        return badCredentials();
      }
      const installationId = Number(listing[1]);
      const visible = installationRepositoriesFor(user, installationId);
      if (!installations.has(installationId) || visible.length === 0) {
        return notFound();
      }
      return json(200, {
        total_count: visible.length,
        repository_selection: installations.get(installationId)?.repository_selection,
        repositories: paginate(visible, url).map(publicFields),
      });
    }

    const repo =
      /^\/repos\/([^/]+)\/([^/]+)(?:\/(branches|tarball|git\/commits|git\/trees|git\/blobs)\/(.+))?$/.exec(
        path,
      );
    if (repo && method === 'GET') {
      const [, owner, name, kind, rest] = repo;
      if (kind === undefined) {
        calls.repository += 1;
      } else if (kind === 'branches') {
        calls.branch += 1;
      } else if (kind === 'git/commits') {
        calls.commit += 1;
      } else if (kind === 'git/trees') {
        calls.tree += 1;
      } else if (kind === 'git/blobs') {
        calls.blob += 1;
      } else {
        calls.tarball += 1;
      }
      // Repository content can be read with a user token or an installation token.
      const installationId = installationTokens.get(token);
      if (!user && (installationId === undefined || !installations.has(installationId))) {
        return badCredentials();
      }
      const fullName = `${owner ?? ''}/${name ?? ''}`.toLowerCase();
      const repository = [...repositories.values()].find(
        (candidate) => candidate.full_name.toLowerCase() === fullName,
      );
      const readable =
        repository !== undefined &&
        (user
          ? userCanRead(user, repository)
          : installationId !== undefined &&
            (installed.get(installationId)?.has(repository.id) ?? false) &&
            installations.get(installationId)?.suspended_at === null);
      if (!repository || !readable) {
        return notFound();
      }
      if (kind === undefined) {
        return json(200, publicFields(repository));
      }
      const ref = decodeURIComponent(rest ?? '');
      if (kind === 'branches') {
        const sha = repository.heads[ref];
        return repository.branches.includes(ref) && sha !== undefined
          ? json(200, { name: ref, commit: { sha }, protected: false })
          : json(404, { message: 'Branch not found' });
      }
      if (kind === 'git/commits') {
        return repository.archives[ref] === undefined
          ? notFound()
          : json(200, { sha: ref, tree: { sha: treeShaOf(ref) }, message: 'A commit' });
      }
      if (kind === 'git/trees') {
        const commitSha = commitByTree.get(ref);
        const tree = commitSha === undefined ? null : loadTree(repository, commitSha);
        if (tree === null) {
          return notFound();
        }
        if (url.searchParams.get('recursive') === null) {
          throw new Error('The fake lists trees recursively only');
        }
        return json(200, { sha: ref, truncated: truncateTrees, tree: (await tree).entries });
      }
      if (kind === 'git/blobs') {
        for (const commitSha of Object.keys(repository.archives)) {
          const content = (await loadTree(repository, commitSha))?.blobs.get(ref);
          if (content !== undefined) {
            const served = corruptBlobs ? Buffer.concat([content, Buffer.from('!')]) : content;
            // GitHub wraps its base64 at 60 characters.
            const encoded = served.toString('base64').replace(/.{60}/g, '$&\n');
            return json(200, {
              sha: ref,
              size: content.length,
              content: encoded,
              encoding: 'base64',
            });
          }
        }
        return notFound();
      }
      // GitHub answers with a redirect to a short-lived download address.
      const downloadToken = randomBytes(16).toString('hex');
      downloads.set(downloadToken, repository.archives[ref] ?? null);
      issuedTokens.push(downloadToken);
      return new Response(null, {
        status: 302,
        headers: {
          location: `https://codeload.github.com/${repository.full_name}/legacy.tar.gz/${ref}?token=${downloadToken}`,
        },
      });
    }

    return json(404, { message: `Not Found (fake GitHub has no ${method} ${url.href})` });
  }

  const fakeFetch: typeof fetch = async (input, init) => {
    if (failure === 'network') {
      throw new TypeError('fetch failed');
    }
    if (failure === 'server-error') {
      return new Response('<html>Unicorn!</html>', { status: 503 });
    }
    if (failure === 'rate-limit') {
      return json(
        403,
        { message: 'API rate limit exceeded' },
        { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1893456000' },
      );
    }

    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.href === 'https://github.com/login/oauth/access_token' && request.method === 'POST') {
      return handleToken(init);
    }
    if (url.origin === 'https://api.github.com') {
      return handleApi(request, url);
    }
    if (url.origin === 'https://codeload.github.com' && request.method === 'GET') {
      calls.download += 1;
      if (request.headers.has('authorization')) {
        throw new Error('The snapshot download must not carry an Authorization header');
      }
      if (downloadFailure === 'network') {
        throw new TypeError('fetch failed');
      }
      if (downloadFailure === 'server-error') {
        return new Response('<html>Unicorn!</html>', { status: 503 });
      }
      const downloadToken = url.searchParams.get('token') ?? '';
      const archive = downloads.get(downloadToken);
      // Each link works once, like a link that expires.
      downloads.delete(downloadToken);
      if (archive === undefined || archive === null) {
        return new Response('Not Found', { status: 404 });
      }
      if (downloadFailure === 'cut-short') {
        // The connection drops after the first half of the snapshot.
        const half = archive.subarray(0, Math.floor(archive.length / 2));
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(half));
              controller.error(new TypeError('terminated'));
            },
          }),
          { status: 200, headers: { 'content-type': 'application/x-gzip' } },
        );
      }
      return new Response(new Uint8Array(archive), {
        status: 200,
        headers: { 'content-type': 'application/x-gzip' },
      });
    }
    return json(404, { message: `Not Found (fake GitHub has no ${request.method} ${url.href})` });
  };

  return {
    fetch: fakeFetch,
    calls,
    issuedTokens,
    appJwts,

    /**
     * Plays the user approving the app on GitHub's authorization page. Takes the URL the
     * API redirected to and returns the callback parameters GitHub would send back.
     */
    approve(authorizeUrl: string, user: FakeGithubUser = OCTOCAT): { code: string; state: string } {
      const url = new URL(authorizeUrl);
      if (url.origin + url.pathname !== 'https://github.com/login/oauth/authorize') {
        throw new Error(`Not a GitHub authorization URL: ${url.origin}${url.pathname}`);
      }
      const params = url.searchParams;
      if (params.get('client_id') !== FAKE_CLIENT_ID) {
        throw new Error('Authorization request has the wrong client_id');
      }
      if (params.get('code_challenge_method') !== 'S256') {
        throw new Error('Authorization request must use PKCE with S256');
      }

      const code = randomBytes(10).toString('hex');
      codes.set(code, {
        user,
        codeChallenge: params.get('code_challenge') ?? '',
        redirectUri: params.get('redirect_uri') ?? '',
      });
      return { code, state: params.get('state') ?? '' };
    },

    /** Creates a repository on GitHub. Its owner has access to it; nobody else does. */
    addRepository(input: {
      owner: string;
      name: string;
      private?: boolean;
      description?: string | null;
      defaultBranch?: string;
      language?: string | null;
      branches?: string[];
    }): FakeRepository {
      const defaultBranch = input.defaultBranch ?? 'main';
      const repository: FakeRepository = {
        id: nextRepositoryId++,
        name: input.name,
        full_name: `${input.owner}/${input.name}`,
        owner: { login: input.owner },
        private: input.private ?? false,
        description: input.description ?? null,
        default_branch: defaultBranch,
        language: input.language === undefined ? 'TypeScript' : input.language,
        html_url: `https://github.com/${input.owner}/${input.name}`,
        branches: [...new Set([defaultBranch, ...(input.branches ?? [])])],
        heads: {},
        archives: {},
      };
      for (const branch of repository.branches) {
        repository.heads[branch] = randomSha();
      }
      repositories.set(repository.id, repository);
      return repository;
    },

    /**
     * Pushes a commit: the branch (the default one unless named) now points at a new
     * commit whose snapshot is `archive`, a tar.gz as built by `buildArchive`. Returns
     * the commit SHA.
     */
    push(repository: FakeRepository, archive: Buffer, branch?: string): string {
      const sha = randomSha();
      const target = branch ?? repository.default_branch;
      if (!repository.branches.includes(target)) {
        repository.branches.push(target);
      }
      repository.heads[target] = sha;
      repository.archives[sha] = archive;
      return sha;
    },

    /** Deletes a branch, as its owner would on GitHub. */
    deleteBranch(repository: FakeRepository, branch: string): void {
      repository.branches = repository.branches.filter((name) => name !== branch);
    },

    /** Changes whether a repository is private, as its owner would on GitHub. */
    setVisibility(repository: FakeRepository, visibility: 'public' | 'private'): void {
      repository.private = visibility === 'private';
    },

    /** Makes the tree endpoint say its answer was cut short, as GitHub does over its limits. */
    truncateTrees(value: boolean): void {
      truncateTrees = value;
    },

    /** Makes the blob endpoint serve content that does not match the blob's hash. */
    corruptBlobs(value: boolean): void {
      corruptBlobs = value;
    },

    /** Makes snapshot downloads fail until called again with `null`. */
    failDownloadsWith(mode: DownloadFailure): void {
      downloadFailure = mode;
    },

    /** Installs the app on an account, covering the given repositories. */
    install(input: {
      account: { login: string; id: number; type?: string };
      repositories: FakeRepository[];
      selection?: 'all' | 'selected';
      suspended?: boolean;
    }): FakeInstallation {
      const id = nextInstallationId++;
      const installation: FakeInstallation = {
        id,
        account: {
          login: input.account.login,
          id: input.account.id,
          type: input.account.type ?? 'User',
        },
        repository_selection: input.selection ?? 'selected',
        suspended_at: input.suspended ? '2026-12-01T00:00:00Z' : null,
        html_url: `https://github.com/settings/installations/${String(id)}`,
        app_slug: FAKE_APP_SLUG,
      };
      installations.set(id, installation);
      installed.set(id, new Set(input.repositories.map((repository) => repository.id)));
      return installation;
    },

    /** Removes the app from an account, as the account owner would. */
    uninstall(installationId: number): void {
      installations.delete(installationId);
      installed.delete(installationId);
    },

    /** Gives a user access to repositories they do not own (a collaborator or org member). */
    grant(user: FakeGithubUser, ...granted: FakeRepository[]): void {
      const ids = grants.get(user.id) ?? new Set<number>();
      for (const repository of granted) {
        ids.add(repository.id);
      }
      grants.set(user.id, ids);
    },

    /** Takes a user's access to a repository away again. */
    revoke(user: FakeGithubUser, repository: FakeRepository): void {
      grants.get(user.id)?.delete(repository.id);
    },

    /** The user revokes the app's authorization: every token issued for them stops working. */
    revokeAuthorization(user: FakeGithubUser): void {
      for (const [token, owner] of accessTokens) {
        if (owner.id === user.id) {
          accessTokens.delete(token);
        }
      }
      for (const [token, owner] of refreshTokens) {
        if (owner.id === user.id) {
          refreshTokens.delete(token);
        }
      }
    },

    /** Makes every request fail until called again with `null`. */
    failWith(mode: Failure): void {
      failure = mode;
    },

    /** Slows the token endpoint down, to widen the window for concurrent refreshes. */
    delayTokenRequests(ms: number): void {
      tokenDelayMs = ms;
    },

    /** Whether GitHub would still accept this access token. */
    acceptsAccessToken(token: string): boolean {
      return accessTokens.has(token);
    },
  };
}

export type FakeGithub = ReturnType<typeof createFakeGithub>;
