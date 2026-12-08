import { Writable } from 'node:stream';
import {
  apiErrorSchema,
  githubInstallationsResponseSchema,
  repositoriesResponseSchema,
  repositoryResponseSchema,
  type Repository,
} from '@codeatlas/shared';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestContext,
  CSRF_HEADERS,
  resetDatabase,
  resetRedis,
  type TestContext,
} from '../../../test/context.js';
import {
  createFakeGithub,
  HUBOT,
  OCTOCAT,
  type FakeGithub,
  type FakeInstallation,
  type FakeRepository,
} from '../../../test/fakeGithub.js';
import { signIn } from '../../../test/signIn.js';
import { createLogger } from '../../lib/logger.js';

const REPOSITORIES = '/api/v1/repositories';
const INSTALLATIONS = '/api/v1/github/installations';
const UNKNOWN_ID = '0193a5c2-7b1e-7c3a-9f00-000000000001';

let ctx: TestContext;
let github: FakeGithub;
const logLines: string[] = [];

let installation: FakeInstallation;
let publicRepo: FakeRepository;
let privateRepo: FakeRepository;

beforeAll(async () => {
  // The real logger at debug level, captured, to prove no token is written to it.
  const logger = createLogger(
    { NODE_ENV: 'test', LOG_LEVEL: 'debug' },
    'api',
    new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logLines.push(chunk.toString());
        callback();
      },
    }),
  );
  ctx = await createTestContext({ fetch: (...args) => github.fetch(...args), logger });
});

beforeEach(async () => {
  await resetDatabase(ctx.db);
  await resetRedis(ctx.redis);
  logLines.length = 0;
  github = createFakeGithub();

  publicRepo = github.addRepository({
    owner: 'octocat',
    name: 'Hello-World',
    description: 'My first repository',
    language: 'TypeScript',
    branches: ['develop', 'feature/login'],
  });
  privateRepo = github.addRepository({
    owner: 'octocat',
    name: 'secret-plans',
    private: true,
    language: null,
  });
  installation = github.install({ account: OCTOCAT, repositories: [publicRepo, privateRepo] });
});

afterAll(async () => {
  await ctx.close();
});

type Agent = Awaited<ReturnType<typeof signIn>>['agent'];

async function installationIdFor(agent: Agent, target: FakeInstallation): Promise<string> {
  const response = await agent.get(INSTALLATIONS);
  const { data } = githubInstallationsResponseSchema.parse(response.body);
  const found = data.installations.find((item) => item.githubInstallationId === target.id);
  if (!found) {
    throw new Error('Installation is not visible to this user');
  }
  return found.id;
}

function connect(agent: Agent, body: Record<string, unknown>) {
  return agent.post(REPOSITORIES).set(CSRF_HEADERS).send(body);
}

/** Connects a repository through the installation and returns it as the API reported it. */
async function connectFromInstallation(
  agent: Agent,
  repository: FakeRepository,
  extra: Record<string, unknown> = {},
): Promise<Repository> {
  const response = await connect(agent, {
    installationId: await installationIdFor(agent, installation),
    githubRepoId: repository.id,
    ...extra,
  });
  if (response.status !== 201) {
    throw new Error(`Connect failed (HTTP ${String(response.status)}): ${response.text}`);
  }
  return repositoryResponseSchema.parse(response.body).data;
}

function errorOf(response: request.Response) {
  return apiErrorSchema.parse(response.body).error;
}

describe('POST /repositories through an installation', () => {
  it('connects a repository the installation grants, with status pending', async () => {
    const { agent } = await signIn(ctx.app, github);
    const installationId = await installationIdFor(agent, installation);
    const before = Date.now();

    const response = await connect(agent, { installationId, githubRepoId: publicRepo.id });

    expect(response.status).toBe(201);
    expect(response.headers['cache-control']).toBe('no-store');
    const { data } = repositoryResponseSchema.parse(response.body);
    expect(data).toEqual({
      id: expect.any(String) as string,
      fullName: 'octocat/Hello-World',
      isPrivate: false,
      description: 'My first repository',
      primaryLanguage: 'TypeScript',
      defaultBranch: 'main',
      trackedBranch: 'main',
      status: 'pending',
      indexedCommitSha: null,
      lastIndexedAt: null,
      fileCount: 0,
      symbolCount: 0,
      chunkCount: 0,
      aiProcessingAcknowledged: false,
      htmlUrl: 'https://github.com/octocat/Hello-World',
      createdAt: expect.any(String) as string,
      lastPushAt: null,
      accessRevokedAt: null,
      latestRun: {
        id: expect.any(String) as string,
        type: 'full',
        trigger: 'initial',
        status: 'queued',
        stage: null,
        headCommitSha: null,
        filesTotal: 0,
        filesProcessed: 0,
        filesChanged: 0,
        chunksTotal: 0,
        chunksEmbedded: 0,
        waitingUntil: null,
        errorCode: null,
        errorMessage: null,
        createdAt: expect.any(String) as string,
        startedAt: null,
        finishedAt: null,
      },
    });

    const user = await ctx.db.user.findFirstOrThrow();
    const row = await ctx.db.repository.findUniqueOrThrow({ where: { id: data.id } });
    expect(row).toMatchObject({
      userId: user.id,
      installationId,
      githubRepoId: BigInt(publicRepo.id),
      owner: 'octocat',
      name: 'Hello-World',
      status: 'pending',
      chunkerVersion: 1,
      embeddingModel: null,
      aiProcessingAckAt: null,
    });
    expect(row.accessCheckedAt?.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('stores a private repository without the acknowledgement when none was given', async () => {
    const { agent } = await signIn(ctx.app, github);

    const repository = await connectFromInstallation(agent, privateRepo);

    expect(repository).toMatchObject({
      isPrivate: true,
      aiProcessingAcknowledged: false,
      primaryLanguage: null,
    });
    const row = await ctx.db.repository.findUniqueOrThrow({ where: { id: repository.id } });
    expect(row.aiProcessingAckAt).toBeNull();
  });

  it('records when the acknowledgement was given', async () => {
    const { agent } = await signIn(ctx.app, github);
    const before = Date.now();

    const repository = await connectFromInstallation(agent, privateRepo, {
      aiProcessingAcknowledged: true,
    });

    expect(repository.aiProcessingAcknowledged).toBe(true);
    const row = await ctx.db.repository.findUniqueOrThrow({ where: { id: repository.id } });
    expect(row.aiProcessingAckAt?.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('tracks another branch when asked, after checking that it exists', async () => {
    const { agent } = await signIn(ctx.app, github);

    const repository = await connectFromInstallation(agent, publicRepo, {
      trackedBranch: 'feature/login',
    });

    expect(repository).toMatchObject({ defaultBranch: 'main', trackedBranch: 'feature/login' });
  });

  it('rejects a branch that does not exist and connects nothing', async () => {
    const { agent } = await signIn(ctx.app, github);

    const response = await connect(agent, {
      installationId: await installationIdFor(agent, installation),
      githubRepoId: publicRepo.id,
      trackedBranch: 'no-such-branch',
    });

    expect(response.status).toBe(400);
    expect(errorOf(response)).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: [{ path: 'body.trackedBranch', message: 'No such branch in this repository' }],
    });
    expect(await ctx.db.repository.count()).toBe(0);
  });

  it('answers 409 when the user connects the same repository twice', async () => {
    const { agent } = await signIn(ctx.app, github);
    await connectFromInstallation(agent, publicRepo);

    const again = await connect(agent, {
      installationId: await installationIdFor(agent, installation),
      githubRepoId: publicRepo.id,
    });
    const byUrl = await connect(agent, { url: 'https://github.com/octocat/Hello-World' });

    for (const response of [again, byUrl]) {
      expect(response.status).toBe(409);
      expect(errorOf(response).code).toBe('CONFLICT');
    }
    expect(await ctx.db.repository.count()).toBe(1);
  });

  it('lets only one of two simultaneous identical requests through', async () => {
    const { agent } = await signIn(ctx.app, github);
    const body = {
      installationId: await installationIdFor(agent, installation),
      githubRepoId: publicRepo.id,
    };

    const responses = await Promise.all([connect(agent, body), connect(agent, body)]);

    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    expect(await ctx.db.repository.count()).toBe(1);
  });

  it('gives two users who connect the same repository separate records', async () => {
    github.grant(HUBOT, publicRepo);
    const octocat = await signIn(ctx.app, github);
    const hubot = await signIn(ctx.app, github, { user: HUBOT });

    const first = await connectFromInstallation(octocat.agent, publicRepo);
    const second = await connectFromInstallation(hubot.agent, publicRepo);

    expect(second.id).not.toBe(first.id);
    expect(await ctx.db.repository.count()).toBe(2);
  });

  it('refuses a repository the installation does not cover', async () => {
    const elsewhere = github.addRepository({ owner: 'octocat', name: 'not-installed' });
    const { agent } = await signIn(ctx.app, github);

    const response = await connect(agent, {
      installationId: await installationIdFor(agent, installation),
      githubRepoId: elsewhere.id,
    });

    expect(response.status).toBe(404);
    expect(errorOf(response).code).toBe('NOT_FOUND');
    expect(await ctx.db.repository.count()).toBe(0);
  });

  it('refuses a private repository the user cannot access, with the same answer as a missing one', async () => {
    const acme = { login: 'acme', id: 9_000_001, type: 'Organization' };
    const reachable = github.addRepository({ owner: 'acme', name: 'reachable', private: true });
    const hidden = github.addRepository({ owner: 'acme', name: 'hidden', private: true });
    const org = github.install({ account: acme, repositories: [reachable, hidden] });
    github.grant(HUBOT, reachable);
    const { agent } = await signIn(ctx.app, github, { user: HUBOT });
    const installationId = await installationIdFor(agent, org);

    const forbidden = await connect(agent, { installationId, githubRepoId: hidden.id });
    const missing = await connect(agent, { installationId, githubRepoId: 999_999_999 });

    expect(forbidden.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(errorOf(forbidden).message).toBe(errorOf(missing).message);
    expect(forbidden.text).not.toContain('hidden');
    expect(await ctx.db.repository.count()).toBe(0);
  });

  it('refuses an installation that is not the user’s, even with a valid repository ID', async () => {
    const octocat = await signIn(ctx.app, github);
    const hubot = await signIn(ctx.app, github, { user: HUBOT });
    const installationId = await installationIdFor(octocat.agent, installation);

    const response = await connect(hubot.agent, { installationId, githubRepoId: privateRepo.id });

    expect(response.status).toBe(404);
    expect(await ctx.db.repository.count()).toBe(0);
  });

  it('refuses an unknown installation without asking GitHub', async () => {
    const { agent } = await signIn(ctx.app, github);
    const before = github.calls.installationRepositories;

    const response = await connect(agent, {
      installationId: UNKNOWN_ID,
      githubRepoId: publicRepo.id,
    });

    expect(response.status).toBe(404);
    expect(github.calls.installationRepositories).toBe(before);
  });
});

describe('POST /repositories by URL', () => {
  it.each([
    'https://github.com/octocat/Hello-World',
    'https://github.com/octocat/Hello-World.git',
    'https://github.com/octocat/Hello-World/',
    'https://github.com/octocat/hello-world/tree/main/src',
    'https://www.github.com/octocat/Hello-World?tab=readme-ov-file',
    'github.com/octocat/Hello-World',
    'octocat/Hello-World',
    '  https://github.com/octocat/Hello-World  ',
  ])('connects a public repository given as %j', async (url) => {
    const { agent } = await signIn(ctx.app, github);

    const response = await connect(agent, { url });

    expect(response.status).toBe(201);
    const { data } = repositoryResponseSchema.parse(response.body);
    // The name comes from GitHub, not from what was typed.
    expect(data).toMatchObject({ fullName: 'octocat/Hello-World', status: 'pending' });
    const row = await ctx.db.repository.findUniqueOrThrow({ where: { id: data.id } });
    expect(row.installationId).toBeNull();
    expect(row.githubRepoId).toBe(BigInt(publicRepo.id));
  });

  it('connects a public repository of someone else, where the app is not installed', async () => {
    const theirs = github.addRepository({ owner: 'torvalds', name: 'linux', language: 'C' });
    const { agent } = await signIn(ctx.app, github);

    const response = await connect(agent, { url: 'https://github.com/torvalds/linux' });

    expect(response.status).toBe(201);
    expect(repositoryResponseSchema.parse(response.body).data).toMatchObject({
      fullName: 'torvalds/linux',
      isPrivate: false,
      primaryLanguage: 'C',
    });
    expect(theirs.id).toBeGreaterThan(0);
  });

  it('refuses a private repository by URL and points to the installation list', async () => {
    const { agent } = await signIn(ctx.app, github);

    const response = await connect(agent, { url: 'https://github.com/octocat/secret-plans' });

    expect(response.status).toBe(400);
    const error = errorOf(response);
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(error.details)).toMatch(/body\.url.*private.*installation/);
    expect(await ctx.db.repository.count()).toBe(0);
  });

  it('answers 404 alike for a repository that does not exist and one the user cannot see', async () => {
    github.addRepository({ owner: 'hubot', name: 'private-notes', private: true });
    const { agent } = await signIn(ctx.app, github);

    const invisible = await connect(agent, { url: 'https://github.com/hubot/private-notes' });
    const missing = await connect(agent, { url: 'https://github.com/hubot/nothing-here' });

    expect(invisible.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(errorOf(invisible).message).toBe(errorOf(missing).message);
  });

  it.each([
    'https://gitlab.com/octocat/Hello-World',
    'https://github.com.evil.example/octocat/Hello-World',
    'https://evil.example/github.com/octocat/Hello-World',
    'https://user:password@github.com/octocat/Hello-World',
    'http://github.com/octocat/Hello-World',
    'https://github.com/octocat',
    'https://github.com/octocat/..',
    'octocat/Hello World',
    'just-a-word',
    '',
  ])('rejects %j without asking GitHub', async (url) => {
    const { agent } = await signIn(ctx.app, github);
    const before = github.calls.repository;

    const response = await connect(agent, { url });

    expect(response.status).toBe(400);
    expect(errorOf(response).code).toBe('VALIDATION_ERROR');
    expect(github.calls.repository).toBe(before);
  });
});

describe('POST /repositories: request rules', () => {
  it('requires a session', async () => {
    const response = await request(ctx.app)
      .post(REPOSITORIES)
      .set(CSRF_HEADERS)
      .send({ url: 'octocat/Hello-World' });

    expect(response.status).toBe(401);
    expect(await ctx.db.repository.count()).toBe(0);
  });

  it('is rejected without the CSRF headers', async () => {
    const { agent } = await signIn(ctx.app, github);

    const response = await agent.post(REPOSITORIES).send({ url: 'octocat/Hello-World' });

    expect(response.status).toBe(403);
    expect(errorOf(response).code).toBe('CSRF_REJECTED');
    expect(await ctx.db.repository.count()).toBe(0);
  });

  it.each([
    ['nothing', {}],
    ['both forms at once', { installationId: UNKNOWN_ID, githubRepoId: 1, url: 'a/b' }],
    ['an installation without a repository', { installationId: UNKNOWN_ID }],
    ['a repository without an installation', { githubRepoId: 1 }],
    ['a malformed installation ID', { installationId: 'abc', githubRepoId: 1 }],
    [
      'a repository ID that is not a positive integer',
      { installationId: UNKNOWN_ID, githubRepoId: -4 },
    ],
    ['a repository ID given as text', { installationId: UNKNOWN_ID, githubRepoId: '12' }],
    ['an unknown field', { url: 'octocat/Hello-World', status: 'ready' }],
    [
      'an acknowledgement that is not a boolean',
      { url: 'octocat/Hello-World', aiProcessingAcknowledged: 'yes' },
    ],
    [
      'a branch name with a control character',
      { url: 'octocat/Hello-World', trackedBranch: 'ma\u0000in' },
    ],
    ['an empty branch name', { url: 'octocat/Hello-World', trackedBranch: '' }],
  ])('rejects a body with %s', async (_label, body) => {
    const { agent } = await signIn(ctx.app, github);

    const response = await connect(agent, body);

    expect(response.status).toBe(400);
    expect(errorOf(response).code).toBe('VALIDATION_ERROR');
    expect(await ctx.db.repository.count()).toBe(0);
  });

  it.each(['network', 'server-error', 'rate-limit'] as const)(
    'answers 502 and connects nothing when GitHub fails with a %s',
    async (mode) => {
      const { agent } = await signIn(ctx.app, github);
      github.failWith(mode);

      const response = await connect(agent, { url: 'octocat/Hello-World' });

      expect(response.status).toBe(502);
      expect(errorOf(response).code).toBe('GITHUB_UNAVAILABLE');
      expect(await ctx.db.repository.count()).toBe(0);
    },
  );

  it('asks the user to sign in again when they revoked the app on GitHub', async () => {
    const { agent } = await signIn(ctx.app, github);
    github.revokeAuthorization(OCTOCAT);

    const response = await connect(agent, { url: 'octocat/Hello-World' });

    expect(response.status).toBe(401);
    expect(errorOf(response).code).toBe('GITHUB_REAUTH_REQUIRED');
  });
});

describe('GET /repositories', () => {
  it('requires a session', async () => {
    expect((await request(ctx.app).get(REPOSITORIES)).status).toBe(401);
  });

  it('is empty for a user who has connected nothing', async () => {
    const { agent } = await signIn(ctx.app, github);

    const response = await agent.get(REPOSITORIES);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: [] });
  });

  it('lists only the signed-in user’s repositories, newest first', async () => {
    github.grant(HUBOT, publicRepo);
    const octocat = await signIn(ctx.app, github);
    const hubot = await signIn(ctx.app, github, { user: HUBOT });
    await connectFromInstallation(octocat.agent, publicRepo);
    await connectFromInstallation(octocat.agent, privateRepo);
    const theirs = await connectFromInstallation(hubot.agent, publicRepo);

    const forOctocat = repositoriesResponseSchema.parse(
      (await octocat.agent.get(REPOSITORIES)).body,
    );
    const forHubot = repositoriesResponseSchema.parse((await hubot.agent.get(REPOSITORIES)).body);

    expect(forOctocat.data.map((item) => item.fullName)).toEqual([
      'octocat/secret-plans',
      'octocat/Hello-World',
    ]);
    expect(forHubot.data.map((item) => item.id)).toEqual([theirs.id]);
  });
});

describe('GET, PATCH and DELETE /repositories/:repositoryId', () => {
  it('returns a repository to its owner', async () => {
    const { agent } = await signIn(ctx.app, github);
    const repository = await connectFromInstallation(agent, publicRepo);

    const response = await agent.get(`${REPOSITORIES}/${repository.id}`);

    expect(response.status).toBe(200);
    expect(repositoryResponseSchema.parse(response.body).data).toEqual(repository);
  });

  it('gives the acknowledgement and withdraws it again', async () => {
    const { agent } = await signIn(ctx.app, github);
    const repository = await connectFromInstallation(agent, privateRepo);
    const path = `${REPOSITORIES}/${repository.id}`;

    const given = await agent
      .patch(path)
      .set(CSRF_HEADERS)
      .send({ aiProcessingAcknowledged: true });
    const first = await ctx.db.repository.findUniqueOrThrow({ where: { id: repository.id } });
    const repeated = await agent
      .patch(path)
      .set(CSRF_HEADERS)
      .send({ aiProcessingAcknowledged: true });
    const second = await ctx.db.repository.findUniqueOrThrow({ where: { id: repository.id } });
    const withdrawn = await agent
      .patch(path)
      .set(CSRF_HEADERS)
      .send({ aiProcessingAcknowledged: false });

    expect(given.status).toBe(200);
    expect(repositoryResponseSchema.parse(given.body).data.aiProcessingAcknowledged).toBe(true);
    // Acknowledging twice keeps the time of the first acknowledgement.
    expect(repeated.status).toBe(200);
    expect(second.aiProcessingAckAt).toEqual(first.aiProcessingAckAt);
    expect(repositoryResponseSchema.parse(withdrawn.body).data.aiProcessingAcknowledged).toBe(
      false,
    );
  });

  it('changes the tracked branch after checking that it exists', async () => {
    const { agent } = await signIn(ctx.app, github);
    const repository = await connectFromInstallation(agent, publicRepo);
    const path = `${REPOSITORIES}/${repository.id}`;

    const changed = await agent.patch(path).set(CSRF_HEADERS).send({ trackedBranch: 'develop' });
    const invalid = await agent.patch(path).set(CSRF_HEADERS).send({ trackedBranch: 'nope' });

    expect(changed.status).toBe(200);
    expect(repositoryResponseSchema.parse(changed.body).data.trackedBranch).toBe('develop');
    expect(invalid.status).toBe(400);
    expect(JSON.stringify(errorOf(invalid).details)).toContain('body.trackedBranch');
    const row = await ctx.db.repository.findUniqueOrThrow({ where: { id: repository.id } });
    expect(row.trackedBranch).toBe('develop');
  });

  it.each([
    ['an empty body', {}],
    ['an unknown field', { status: 'ready' }],
    ['a field the client may not set', { aiProcessingAcknowledged: true, isPrivate: false }],
    ['a branch that is not text', { trackedBranch: 7 }],
  ])('rejects a PATCH with %s', async (_label, body) => {
    const { agent } = await signIn(ctx.app, github);
    const repository = await connectFromInstallation(agent, publicRepo);

    const response = await agent
      .patch(`${REPOSITORIES}/${repository.id}`)
      .set(CSRF_HEADERS)
      .send(body);

    expect(response.status).toBe(400);
    expect(errorOf(response).code).toBe('VALIDATION_ERROR');
  });

  it('disconnects a repository', async () => {
    const { agent } = await signIn(ctx.app, github);
    const repository = await connectFromInstallation(agent, publicRepo);
    const path = `${REPOSITORIES}/${repository.id}`;

    const deleted = await agent.delete(path).set(CSRF_HEADERS);
    const after = await agent.get(path);
    const again = await agent.delete(path).set(CSRF_HEADERS);

    expect(deleted.status).toBe(204);
    expect(deleted.text).toBe('');
    expect(after.status).toBe(404);
    expect(again.status).toBe(404);
    expect(await ctx.db.repository.count()).toBe(0);
    // The installation record is shared and stays; the repository can be connected again.
    expect(await ctx.db.githubInstallation.count()).toBe(1);
    expect((await connectFromInstallation(agent, publicRepo)).id).not.toBe(repository.id);
  });

  it('answers 404 to a second user on every repository route and changes nothing', async () => {
    github.grant(HUBOT, privateRepo);
    const octocat = await signIn(ctx.app, github);
    const hubot = await signIn(ctx.app, github, { user: HUBOT });
    const repository = await connectFromInstallation(octocat.agent, privateRepo);
    const path = `${REPOSITORIES}/${repository.id}`;

    const responses = [
      await hubot.agent.get(path),
      await hubot.agent.patch(path).set(CSRF_HEADERS).send({ aiProcessingAcknowledged: true }),
      // An invalid body must not be reported before ownership is checked.
      await hubot.agent.patch(path).set(CSRF_HEADERS).send({ nonsense: true }),
      await hubot.agent.delete(path).set(CSRF_HEADERS),
    ];
    const unknown = await hubot.agent.get(`${REPOSITORIES}/${UNKNOWN_ID}`);

    for (const response of responses) {
      expect(response.status).toBe(404);
      expect(errorOf(response)).toMatchObject({ code: 'NOT_FOUND' });
      // Indistinguishable from an ID that does not exist at all.
      expect(errorOf(response).message).toBe(errorOf(unknown).message);
      expect(response.text).not.toContain('secret-plans');
    }
    const row = await ctx.db.repository.findUniqueOrThrow({ where: { id: repository.id } });
    expect(row.aiProcessingAckAt).toBeNull();
    expect((await octocat.agent.get(path)).status).toBe(200);
  });

  it('requires a session on every repository route', async () => {
    const { agent } = await signIn(ctx.app, github);
    const repository = await connectFromInstallation(agent, publicRepo);
    const path = `${REPOSITORIES}/${repository.id}`;
    const anonymous = request(ctx.app);

    const responses = [
      await anonymous.get(path),
      await anonymous.patch(path).set(CSRF_HEADERS).send({ aiProcessingAcknowledged: true }),
      await anonymous.delete(path).set(CSRF_HEADERS),
    ];

    for (const response of responses) {
      expect(response.status).toBe(401);
    }
    expect(await ctx.db.repository.count()).toBe(1);
  });

  it('rejects PATCH and DELETE without the CSRF headers', async () => {
    const { agent } = await signIn(ctx.app, github);
    const repository = await connectFromInstallation(agent, publicRepo);
    const path = `${REPOSITORIES}/${repository.id}`;

    const patch = await agent.patch(path).send({ aiProcessingAcknowledged: true });
    const remove = await agent.delete(path);

    expect(patch.status).toBe(403);
    expect(remove.status).toBe(403);
    expect(await ctx.db.repository.count()).toBe(1);
  });

  it('rejects a malformed repository ID before touching the database', async () => {
    const { agent } = await signIn(ctx.app, github);

    const response = await agent.get(`${REPOSITORIES}/1%27%20OR%201=1`);

    expect(response.status).toBe(400);
    expect(errorOf(response)).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: [{ path: 'params.repositoryId', message: 'Invalid UUID' }],
    });
  });

  it('lets a repository whose access was revoked be viewed and disconnected, but not changed', async () => {
    const { agent } = await signIn(ctx.app, github);
    const repository = await connectFromInstallation(agent, privateRepo);
    await ctx.db.repository.update({
      where: { id: repository.id },
      data: { status: 'access_revoked' },
    });
    const path = `${REPOSITORIES}/${repository.id}`;

    const view = await agent.get(path);
    const change = await agent
      .patch(path)
      .set(CSRF_HEADERS)
      .send({ aiProcessingAcknowledged: true });
    const remove = await agent.delete(path).set(CSRF_HEADERS);

    expect(view.status).toBe(200);
    expect(repositoryResponseSchema.parse(view.body).data.status).toBe('access_revoked');
    expect(change.status).toBe(403);
    expect(errorOf(change).code).toBe('REPOSITORY_ACCESS_REVOKED');
    expect(remove.status).toBe(204);
  });
});

describe('stored repositories', () => {
  it('are deleted with their user', async () => {
    const { agent } = await signIn(ctx.app, github);
    await connectFromInstallation(agent, publicRepo);
    await connectFromInstallation(agent, privateRepo);

    await ctx.db.user.deleteMany();

    expect(await ctx.db.repository.count()).toBe(0);
    expect(await ctx.db.githubInstallation.count()).toBe(1);
  });

  it('outlive their installation record, losing only the link to it', async () => {
    const { agent } = await signIn(ctx.app, github);
    const repository = await connectFromInstallation(agent, publicRepo);

    await ctx.db.githubInstallation.deleteMany();

    const row = await ctx.db.repository.findUniqueOrThrow({ where: { id: repository.id } });
    expect(row.installationId).toBeNull();
  });

  it('cannot hold the same GitHub repository twice for one user', async () => {
    const { agent } = await signIn(ctx.app, github);
    await connectFromInstallation(agent, publicRepo);
    const row = await ctx.db.repository.findFirstOrThrow();

    await expect(
      ctx.db.repository.create({
        data: {
          userId: row.userId,
          githubRepoId: row.githubRepoId,
          owner: 'x',
          name: 'y',
          fullName: 'x/y',
          isPrivate: false,
          defaultBranch: 'main',
          trackedBranch: 'main',
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });
});

describe('secrets', () => {
  it('no GitHub token appears in any response or log line of the repository flow', async () => {
    const { agent } = await signIn(ctx.app, github);
    const repository = await connectFromInstallation(agent, privateRepo);
    const path = `${REPOSITORIES}/${repository.id}`;

    const bodies = [
      (await agent.get(REPOSITORIES)).text,
      (await agent.get(path)).text,
      (await agent.patch(path).set(CSRF_HEADERS).send({ aiProcessingAcknowledged: true })).text,
      (await connect(agent, { url: 'https://github.com/nobody/nothing' })).text,
      (await agent.delete(path).set(CSRF_HEADERS)).text,
    ].join('\n');
    const log = logLines.join('');

    expect(log).toMatch(/repository connected/);
    expect(log).toMatch(/repository disconnected/);
    expect(github.issuedTokens.length).toBeGreaterThan(0);
    for (const token of github.issuedTokens) {
      expect(bodies).not.toContain(token);
      expect(log).not.toContain(token);
    }
    // Repository names are not secrets, but the log identifies repositories by ID only.
    expect(log).not.toContain('secret-plans');
  });
});
