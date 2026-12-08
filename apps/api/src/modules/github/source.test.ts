import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { archiveOf } from '../../../test/archives.js';
import {
  createTestContext,
  resetDatabase,
  resetRedis,
  type TestContext,
} from '../../../test/context.js';
import {
  createFakeGithub,
  OCTOCAT,
  type FakeGithub,
  type FakeInstallation,
  type FakeRepository,
} from '../../../test/fakeGithub.js';
import {
  connectRepository,
  createWorkerGithub,
  installationIdFor,
} from '../../../test/indexing.js';
import { signIn } from '../../../test/signIn.js';
import { tokenCipherFromEnv } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { gitBlobSha } from '../indexing/hash.js';
import {
  createGithubModule,
  SourceNotAccessibleError,
  type RepositorySource,
  type RepositorySourceTarget,
} from './index.js';

let ctx: TestContext;
let github: FakeGithub;
let installation: FakeInstallation;
let privateRepo: FakeRepository;
let publicRepo: FakeRepository;
/** The private repository, read through the installation. */
let viaInstallation: RepositorySourceTarget;
/** The public repository, read with the user's own access. */
let viaUser: RepositorySourceTarget;

beforeAll(async () => {
  ctx = await createTestContext({ fetch: (...args) => github.fetch(...args) });
});

beforeEach(async () => {
  await resetDatabase(ctx.db);
  await resetRedis(ctx.redis);
  ctx.queue.jobs.length = 0;

  github = createFakeGithub();
  privateRepo = github.addRepository({ owner: 'octocat', name: 'secret-plans', private: true });
  publicRepo = github.addRepository({ owner: 'hubot', name: 'public-tools' });
  installation = github.install({ account: OCTOCAT, repositories: [privateRepo] });

  const { agent } = await signIn(ctx.app, github);
  const installationId = await installationIdFor(agent, installation);
  await connectRepository(agent, { installationId, githubRepoId: privateRepo.id });
  const user = await ctx.db.user.findFirstOrThrow();
  viaInstallation = { userId: user.id, installationId, owner: 'octocat', name: 'secret-plans' };
  viaUser = { userId: user.id, installationId: null, owner: 'hubot', name: 'public-tools' };
});

afterAll(async () => {
  await ctx.close();
});

function open(target: RepositorySourceTarget): Promise<RepositorySource> {
  return createWorkerGithub(ctx, github).getRepositorySource(target);
}

/** A source whose GitHub answers pass through `rewrite` first. */
function openWith(
  target: RepositorySourceTarget,
  rewrite: (response: Response, url: URL) => Response,
): Promise<RepositorySource> {
  const module = createGithubModule({
    env: ctx.env,
    db: ctx.db,
    redis: ctx.redis,
    logger: ctx.logger,
    cipher: tokenCipherFromEnv(ctx.env),
    fetch: async (input, init) => {
      const response = await github.fetch(input, init);
      return rewrite(response, new URL(new Request(input, init).url));
    },
  });
  return module.getRepositorySource(target);
}

async function read(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function unavailable(promise: Promise<unknown>): Promise<void> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AppError);
  expect((error as AppError).code).toBe('GITHUB_UNAVAILABLE');
}

describe('getBranchHead', () => {
  it('returns the commit the branch points at', async () => {
    const sha = github.push(privateRepo, await archiveOf({ 'a.ts': 'a\n' }));
    const source = await open(viaInstallation);
    expect(await source.getBranchHead('main')).toBe(sha);
  });

  it('returns null for a branch that does not exist in a repository that can be read', async () => {
    const source = await open(viaInstallation);
    expect(await source.getBranchHead('no-such-branch')).toBeNull();
  });

  it('throws SourceNotAccessibleError when the repository itself cannot be read', async () => {
    const source = await open({ ...viaInstallation, name: 'not-covered' });
    await expect(source.getBranchHead('main')).rejects.toBeInstanceOf(SourceNotAccessibleError);
  });

  it('reports a rate limit as GitHub being unavailable, not as lost access', async () => {
    const source = await open(viaInstallation);
    github.failWith('rate-limit');
    await unavailable(source.getBranchHead('main'));
  });

  it('refuses an answer without a commit SHA', async () => {
    const source = await openWith(viaInstallation, (response, url) =>
      url.pathname.includes('/branches/')
        ? Response.json({ name: 'main', commit: { sha: 'not-a-sha' } })
        : response,
    );
    await unavailable(source.getBranchHead('main'));
  });
});

describe('getTree and getBlob', () => {
  it('list a commit’s files with their hashes, and read one file by its hash', async () => {
    const sha = github.push(
      privateRepo,
      await archiveOf({ 'README.md': '# Hi\n', 'src/a.ts': 'export const a = 1;\n' }),
    );
    const source = await open(viaInstallation);

    const tree = await source.getTree(sha);

    expect(tree.truncated).toBe(false);
    expect(tree.entries.map((entry) => [entry.path, entry.type, entry.size])).toEqual([
      ['README.md', 'blob', 5],
      ['src', 'tree', null],
      ['src/a.ts', 'blob', 20],
    ]);
    const file = tree.entries.find((entry) => entry.path === 'src/a.ts');
    expect(file?.sha).toBe(gitBlobSha(Buffer.from('export const a = 1;\n')));
    expect(Buffer.from(await source.getBlob(file?.sha ?? '')).toString('utf8')).toBe(
      'export const a = 1;\n',
    );
    expect(github.calls).toMatchObject({ commit: 1, tree: 1, blob: 1, tarball: 0 });
  });

  it('report a truncated list as GitHub says it', async () => {
    const sha = github.push(privateRepo, await archiveOf({ 'a.ts': 'a\n' }));
    github.truncateTrees(true);
    const source = await open(viaInstallation);
    expect((await source.getTree(sha)).truncated).toBe(true);
  });

  it('throw SourceNotAccessibleError when the repository cannot be read', async () => {
    const sha = github.push(privateRepo, await archiveOf({ 'a.ts': 'a\n' }));
    const source = await open({ ...viaInstallation, name: 'not-covered' });
    await expect(source.getTree(sha)).rejects.toBeInstanceOf(SourceNotAccessibleError);
    await expect(source.getBlob('a'.repeat(40))).rejects.toBeInstanceOf(SourceNotAccessibleError);
  });

  it('report a rate limit and unexpected answers as GitHub being unavailable', async () => {
    const sha = github.push(privateRepo, await archiveOf({ 'a.ts': 'a\n' }));
    const odd = await openWith(viaInstallation, (response, url) =>
      url.pathname.includes('/git/trees/')
        ? Response.json({ truncated: false, tree: [{ path: 'a.ts', type: 'symlink' }] })
        : url.pathname.includes('/git/blobs/')
          ? Response.json({ content: 'YQo=', encoding: 'utf-8' })
          : response,
    );
    await unavailable(odd.getTree(sha));
    await unavailable(odd.getBlob(gitBlobSha(Buffer.from('a\n'))));

    const source = await open(viaInstallation);
    github.failWith('rate-limit');
    await unavailable(source.getTree(sha));
  });
});

describe('openArchive', () => {
  it('follows GitHub’s redirect and streams the snapshot, without credentials on the download', async () => {
    const archive = await archiveOf({ 'a.ts': 'a\n', 'b.ts': 'b\n' });
    const sha = github.push(privateRepo, archive);
    const source = await open(viaInstallation);

    const stream = await source.openArchive(sha);

    // The fake refuses a download that carries an Authorization header.
    expect((await read(stream)).equals(archive)).toBe(true);
    expect(github.calls.tarball).toBe(1);
    expect(github.calls.download).toBe(1);
    expect(github.calls.installationToken).toBe(1);
  });

  it('uses the user’s own access for a repository without an installation', async () => {
    const archive = await archiveOf({ 'main.go': 'package main\n' });
    const sha = github.push(publicRepo, archive);
    const source = await open(viaUser);

    expect((await read(await source.openArchive(sha))).equals(archive)).toBe(true);
    expect(github.calls.installationToken).toBe(0);
  });

  it.each([
    ['another site', 'https://evil.example/octocat/secret-plans.tar.gz'],
    ['a look-alike host', 'https://codeload.github.com.evil.example/x.tar.gz'],
    ['plain HTTP', 'http://codeload.github.com/octocat/secret-plans/legacy.tar.gz/main'],
    ['a local address', 'https://127.0.0.1/x.tar.gz'],
    ['something that is not a URL', 'not a url'],
  ])('refuses a redirect to %s and requests nothing from it', async (_name, location) => {
    const sha = github.push(privateRepo, await archiveOf({ 'a.ts': 'a\n' }));
    const requested: string[] = [];
    const source = await openWith(viaInstallation, (response, url) => {
      requested.push(url.hostname);
      return response.status === 302
        ? new Response(null, { status: 302, headers: { location } })
        : response;
    });

    await unavailable(source.openArchive(sha));
    expect(requested.every((host) => host === 'api.github.com')).toBe(true);
  });

  it('refuses an answer that is not a redirect with a location', async () => {
    const sha = github.push(privateRepo, await archiveOf({ 'a.ts': 'a\n' }));
    const source = await openWith(viaInstallation, (response) =>
      response.status === 302 ? new Response(null, { status: 302 }) : response,
    );
    await unavailable(source.openArchive(sha));
  });

  it('throws SourceNotAccessibleError when GitHub refuses the archive', async () => {
    const sha = github.push(privateRepo, await archiveOf({ 'a.ts': 'a\n' }));
    const source = await open(viaInstallation);
    github.uninstall(installation.id);
    await expect(source.openArchive(sha)).rejects.toBeInstanceOf(SourceNotAccessibleError);
  });

  it('throws SourceNotAccessibleError when the download link leads nowhere', async () => {
    const source = await open(viaInstallation);
    await expect(source.openArchive('f'.repeat(40))).rejects.toBeInstanceOf(
      SourceNotAccessibleError,
    );
  });

  it.each(['server-error', 'network'] as const)(
    'reports a failed download (%s) as GitHub being unavailable',
    async (mode) => {
      const sha = github.push(privateRepo, await archiveOf({ 'a.ts': 'a\n' }));
      const source = await open(viaInstallation);
      github.failDownloadsWith(mode);
      await unavailable(source.openArchive(sha));
    },
  );
});

describe('getRepositorySource', () => {
  it('throws SourceNotAccessibleError for an installation CodeAtlas does not know', async () => {
    await expect(
      open({ ...viaInstallation, installationId: '0193a5c2-7b1e-7c3a-9f00-000000000001' }),
    ).rejects.toBeInstanceOf(SourceNotAccessibleError);
  });

  it('throws SourceNotAccessibleError when the app was uninstalled', async () => {
    github.uninstall(installation.id);
    await expect(open(viaInstallation)).rejects.toBeInstanceOf(SourceNotAccessibleError);
  });
});
