import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import {
  apiErrorSchema,
  indexRunDetailResponseSchema,
  indexRunResponseSchema,
  indexRunsResponseSchema,
  repositoriesResponseSchema,
  repositoryResponseSchema,
  type Repository,
} from '@codeatlas/shared';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { archiveOf } from '../../../test/archives.js';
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
import {
  connectRepository,
  createTestOrchestrator,
  installationIdFor,
  REPOSITORIES,
  type Agent,
} from '../../../test/indexing.js';
import { signIn } from '../../../test/signIn.js';
import { createLogger } from '../../lib/logger.js';
import type { IndexOrchestrator } from './orchestrator.js';
import { failRun, RUN_ERROR_MESSAGES } from './runs.js';

const UNKNOWN_ID = '0193a5c2-7b1e-7c3a-9f00-000000000001';

let ctx: TestContext;
let github: FakeGithub;
let tempRoot: string;
let orchestrator: IndexOrchestrator;
let agent: Agent;
const logLines: string[] = [];

let installation: FakeInstallation;
let privateRepo: FakeRepository;
let publicRepo: FakeRepository;

beforeAll(async () => {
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
  ctx.queue.jobs.length = 0;
  ctx.queue.failEnqueue(false);

  github = createFakeGithub();
  privateRepo = github.addRepository({ owner: 'octocat', name: 'secret-plans', private: true });
  publicRepo = github.addRepository({ owner: 'octocat', name: 'Hello-World' });
  installation = github.install({ account: OCTOCAT, repositories: [privateRepo, publicRepo] });

  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codeatlas-routes-test-'));
  orchestrator = createTestOrchestrator(ctx, github, { tempRoot });
  ({ agent } = await signIn(ctx.app, github));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

afterAll(async () => {
  await ctx.close();
});

function runsPath(repositoryId: string): string {
  return `${REPOSITORIES}/${repositoryId}/index-runs`;
}

function start(as: Agent, repositoryId: string, body: unknown = {}) {
  return as
    .post(runsPath(repositoryId))
    .set(CSRF_HEADERS)
    .send(body as object);
}

function errorOf(response: request.Response) {
  return apiErrorSchema.parse(response.body).error;
}

async function connectPrivate(as: Agent = agent): Promise<Repository> {
  return connectRepository(as, {
    installationId: await installationIdFor(as, installation),
    githubRepoId: privateRepo.id,
  });
}

/** Connects the private repository and lets its first run finish (as failed, to free the slot). */
async function connectAndSettle(): Promise<Repository> {
  const repository = await connectPrivate();
  await failRun(ctx.db, repository.latestRun?.id ?? '', 'INTERRUPTED');
  ctx.queue.jobs.length = 0;
  return repository;
}

describe('connecting a repository', () => {
  it('queues its first index run, with a job that carries IDs only', async () => {
    const repository = await connectPrivate();

    expect(repository.status).toBe('pending');
    expect(repository.latestRun).toMatchObject({
      type: 'full',
      trigger: 'initial',
      status: 'queued',
      stage: null,
    });
    expect(ctx.queue.jobs).toEqual([
      { runId: repository.latestRun?.id, repositoryId: repository.id },
    ]);
    // Nothing else is in the payload: no token, no path, no name.
    expect(Object.keys(ctx.queue.jobs[0] ?? {}).sort()).toEqual(['repositoryId', 'runId']);
  });

  it('still connects when the queue cannot be reached, with the run recorded as failed', async () => {
    ctx.queue.failEnqueue(true);

    const repository = await connectPrivate();

    expect(repository.latestRun).toMatchObject({
      status: 'failed',
      errorCode: 'QUEUE_UNAVAILABLE',
      errorMessage: RUN_ERROR_MESSAGES.QUEUE_UNAVAILABLE,
    });
    expect(ctx.queue.jobs).toEqual([]);
    const row = await ctx.db.repository.findUniqueOrThrow({ where: { id: repository.id } });
    expect(row.status).toBe('failed');

    // And it can be started by hand once the queue is back.
    ctx.queue.failEnqueue(false);
    const retry = await start(agent, repository.id);
    expect(retry.status).toBe(202);
  });

  it('reports the latest run with the repository, alone and in the list', async () => {
    github.push(privateRepo, await archiveOf({ 'a.ts': 'a\n' }));
    const first = await connectPrivate();
    const second = await connectRepository(agent, { url: publicRepo.html_url });
    await orchestrator.run(first.latestRun?.id ?? '', { finalAttempt: true });
    // A repository without any run, as one connected before indexing existed would be.
    await ctx.db.indexRun.deleteMany({ where: { repositoryId: second.id } });

    const one = await agent.get(`${REPOSITORIES}/${first.id}`);
    expect(repositoryResponseSchema.parse(one.body).data).toMatchObject({
      status: 'ready',
      fileCount: 1,
      latestRun: { id: first.latestRun?.id, status: 'completed', filesTotal: 1 },
    });

    const list = await agent.get(REPOSITORIES);
    const { data } = repositoriesResponseSchema.parse(list.body);
    expect(data.map((item) => [item.id, item.latestRun?.status ?? null])).toEqual([
      [second.id, null],
      [first.id, 'completed'],
    ]);
  });
});

describe('POST /repositories/:repositoryId/index-runs', () => {
  it('starts a full run and answers 202', async () => {
    const repository = await connectAndSettle();

    const response = await start(agent, repository.id);

    expect(response.status).toBe(202);
    expect(response.headers['cache-control']).toBe('no-store');
    const { data } = indexRunResponseSchema.parse(response.body);
    expect(data).toEqual({
      id: expect.any(String) as string,
      type: 'full',
      trigger: 'manual',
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
    });
    expect(ctx.queue.jobs).toEqual([{ runId: data.id, repositoryId: repository.id }]);
  });

  it('accepts an empty body and an explicit mode', async () => {
    const repository = await connectAndSettle();
    const bare = await agent.post(runsPath(repository.id)).set(CSRF_HEADERS);
    expect(bare.status).toBe(202);

    await failRun(ctx.db, indexRunResponseSchema.parse(bare.body).data.id, 'INTERRUPTED');
    const explicit = await start(agent, repository.id, { mode: 'full' });
    expect(explicit.status).toBe(202);
    expect(indexRunResponseSchema.parse(explicit.body).data).toMatchObject({ type: 'full' });
  });

  it('starts an incremental run for "Sync now"', async () => {
    const repository = await connectAndSettle();

    const response = await start(agent, repository.id, { mode: 'incremental' });

    expect(response.status).toBe(202);
    const { data } = indexRunResponseSchema.parse(response.body);
    expect(data).toMatchObject({ type: 'incremental', trigger: 'manual', status: 'queued' });
    expect(ctx.queue.jobs).toEqual([{ runId: data.id, repositoryId: repository.id }]);
  });

  it('returns the run already under way with 200 instead of starting a second one', async () => {
    const repository = await connectPrivate();
    const initialRunId = repository.latestRun?.id;

    const queued = await start(agent, repository.id);
    expect(queued.status).toBe(200);
    expect(indexRunResponseSchema.parse(queued.body).data.id).toBe(initialRunId);

    // The same once the worker has picked it up.
    await ctx.db.indexRun.update({
      where: { id: initialRunId ?? '' },
      data: { status: 'running', stage: 'fetching' },
    });
    const running = await start(agent, repository.id);
    expect(running.status).toBe(200);
    expect(indexRunResponseSchema.parse(running.body).data).toMatchObject({
      id: initialRunId,
      status: 'running',
      stage: 'fetching',
    });

    expect(await ctx.db.indexRun.count()).toBe(1);
    expect(ctx.queue.jobs).toHaveLength(1);
  });

  it('starts exactly one run when two requests arrive at once', async () => {
    const repository = await connectAndSettle();

    const responses = await Promise.all([
      start(agent, repository.id),
      start(agent, repository.id),
      start(agent, repository.id),
    ]);

    expect(responses.map((response) => response.status).sort()).toEqual([200, 200, 202]);
    const ids = new Set(
      responses.map((response) => indexRunResponseSchema.parse(response.body).data.id),
    );
    expect(ids.size).toBe(1);
    expect(await ctx.db.indexRun.count({ where: { status: { in: ['queued', 'running'] } } })).toBe(
      1,
    );
    expect(ctx.queue.jobs).toHaveLength(1);
  });

  it('answers 503 when the queue cannot be reached, and records the run as failed', async () => {
    const repository = await connectAndSettle();
    ctx.queue.failEnqueue(true);

    const response = await start(agent, repository.id);

    expect(response.status).toBe(503);
    expect(errorOf(response).code).toBe('SERVICE_UNAVAILABLE');
    const runs = await ctx.db.indexRun.findMany({ orderBy: { id: 'desc' } });
    expect(runs[0]).toMatchObject({
      trigger: 'manual',
      status: 'failed',
      errorCode: 'QUEUE_UNAVAILABLE',
    });
    // No run is left behind that would block the next attempt.
    ctx.queue.failEnqueue(false);
    expect((await start(agent, repository.id)).status).toBe(202);
  });

  it('rejects a body it does not understand', async () => {
    const repository = await connectAndSettle();

    for (const body of [{ mode: 'partial' }, { mode: 'full', force: true }, { branch: 'x' }]) {
      const response = await start(agent, repository.id, body);
      expect(response.status).toBe(400);
      expect(errorOf(response).code).toBe('VALIDATION_ERROR');
    }
    expect(ctx.queue.jobs).toEqual([]);
  });

  it('requires the CSRF headers', async () => {
    const repository = await connectAndSettle();

    const response = await agent.post(runsPath(repository.id)).send({});

    expect(response.status).toBe(403);
    expect(errorOf(response).code).toBe('CSRF_REJECTED');
    expect(ctx.queue.jobs).toEqual([]);
  });

  it('allows ten starts an hour for a repository', async () => {
    const repository = await connectPrivate();

    // The first run is still active, so each of these returns it; they count all the same.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await start(agent, repository.id)).status).toBe(200);
    }
    const limited = await start(agent, repository.id);

    expect(limited.status).toBe(429);
    expect(errorOf(limited).code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    // Viewing is not affected.
    expect((await agent.get(runsPath(repository.id))).status).toBe(200);
  });

  it('keeps at most fifty finished runs for a repository', async () => {
    const repository = await connectAndSettle();
    await ctx.db.indexRun.createMany({
      data: Array.from({ length: 55 }, () => ({
        repositoryId: repository.id,
        type: 'full' as const,
        trigger: 'manual' as const,
        status: 'completed' as const,
      })),
    });
    const oldest = await ctx.db.indexRun.findFirstOrThrow({ orderBy: { id: 'asc' } });

    const response = await start(agent, repository.id);

    expect(response.status).toBe(202);
    expect(await ctx.db.indexRun.count({ where: { status: { not: 'queued' } } })).toBe(50);
    expect(await ctx.db.indexRun.count({ where: { status: 'queued' } })).toBe(1);
    expect(await ctx.db.indexRun.findUnique({ where: { id: oldest.id } })).toBeNull();
  });
});

describe('access is checked again when a run is started by hand', () => {
  it('marks the repository revoked and answers 403 when the user lost access', async () => {
    github.grant(HUBOT, privateRepo);
    const hubot = await signIn(ctx.app, github, { user: HUBOT });
    const repository = await connectPrivate(hubot.agent);
    await failRun(ctx.db, repository.latestRun?.id ?? '', 'INTERRUPTED');
    ctx.queue.jobs.length = 0;
    github.revoke(HUBOT, privateRepo);

    const response = await start(hubot.agent, repository.id);

    expect(response.status).toBe(403);
    expect(errorOf(response).code).toBe('REPOSITORY_ACCESS_REVOKED');
    expect(ctx.queue.jobs).toEqual([]);
    expect(await ctx.db.indexRun.count()).toBe(1);
    const row = await ctx.db.repository.findUniqueOrThrow({ where: { id: repository.id } });
    expect(row.status).toBe('access_revoked');
    // The purge's grace period runs from here.
    expect(row.accessRevokedAt).not.toBeNull();
    const events = await ctx.db.activityEvent.findMany({ where: { repositoryId: repository.id } });
    expect(
      events
        .filter((event) => event.type === 'repository.access_revoked')
        .map((event) => event.data),
    ).toEqual([{ reason: 'access_check' }]);

    // From here on its runs cannot be read either, until access is back.
    const list = await hubot.agent.get(runsPath(repository.id));
    expect(list.status).toBe(403);
    expect(errorOf(list).code).toBe('REPOSITORY_ACCESS_REVOKED');
    const detail = await hubot.agent.get(
      `${runsPath(repository.id)}/${repository.latestRun?.id ?? ''}`,
    );
    expect(detail.status).toBe(403);
  });

  it('records the revocation once, however often it is tried', async () => {
    const repository = await connectAndSettle();
    github.uninstall(installation.id);

    expect((await start(agent, repository.id)).status).toBe(403);
    expect((await start(agent, repository.id)).status).toBe(403);

    const events = await ctx.db.activityEvent.findMany({
      where: { repositoryId: repository.id, type: 'repository.access_revoked' },
    });
    expect(events).toHaveLength(1);
  });

  it('restores a revoked repository and starts the run once access is back', async () => {
    github.grant(HUBOT, privateRepo);
    const hubot = await signIn(ctx.app, github, { user: HUBOT });
    const repository = await connectPrivate(hubot.agent);
    await failRun(ctx.db, repository.latestRun?.id ?? '', 'INTERRUPTED');
    github.revoke(HUBOT, privateRepo);
    expect((await start(hubot.agent, repository.id)).status).toBe(403);

    github.grant(HUBOT, privateRepo);
    const before = Date.now();
    const response = await start(hubot.agent, repository.id);

    expect(response.status).toBe(202);
    const row = await ctx.db.repository.findUniqueOrThrow({ where: { id: repository.id } });
    // Never indexed, so it goes back to waiting for its first index.
    expect(row.status).toBe('pending');
    expect(row.accessRevokedAt).toBeNull();
    expect(row.accessCheckedAt?.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it('restores a revoked repository that was indexed before to ready', async () => {
    github.push(privateRepo, await archiveOf({ 'a.ts': 'a\n' }));
    const repository = await connectPrivate();
    await orchestrator.run(repository.latestRun?.id ?? '', { finalAttempt: true });
    await ctx.db.repository.update({
      where: { id: repository.id },
      data: { status: 'access_revoked' },
    });

    const response = await start(agent, repository.id);

    expect(response.status).toBe(202);
    const row = await ctx.db.repository.findUniqueOrThrow({ where: { id: repository.id } });
    expect(row.status).toBe('ready');
  });

  it('stores the new visibility of a repository made private, which then needs the acknowledgement', async () => {
    const repository = await connectRepository(agent, {
      installationId: await installationIdFor(agent, installation),
      githubRepoId: publicRepo.id,
    });
    await failRun(ctx.db, repository.latestRun?.id ?? '', 'INTERRUPTED');
    expect(repository.isPrivate).toBe(false);
    github.setVisibility(publicRepo, 'private');

    const response = await start(agent, repository.id);

    // Connected through the installation, so it can still be read.
    expect(response.status).toBe(202);
    const detail = repositoryResponseSchema.parse(
      (await agent.get(`${REPOSITORIES}/${repository.id}`)).body,
    );
    expect(detail.data.isPrivate).toBe(true);
    expect(detail.data.aiProcessingAcknowledged).toBe(false);
    expect(logLines.join('')).toContain('repository visibility changed');
  });

  it('stores the new visibility of a private repository made public', async () => {
    const repository = await connectAndSettle();
    expect(repository.isPrivate).toBe(true);
    github.setVisibility(privateRepo, 'public');

    expect((await start(agent, repository.id)).status).toBe(202);

    const row = await ctx.db.repository.findUniqueOrThrow({ where: { id: repository.id } });
    expect(row.isPrivate).toBe(false);
  });

  it('revokes a repository connected by address once it has become private', async () => {
    const repository = await connectRepository(agent, { url: publicRepo.html_url });
    await failRun(ctx.db, repository.latestRun?.id ?? '', 'INTERRUPTED');
    ctx.queue.jobs.length = 0;
    // The owner can still read it, but it was connected as a public repository.
    github.setVisibility(publicRepo, 'private');

    const response = await start(agent, repository.id);

    expect(response.status).toBe(403);
    expect(errorOf(response).code).toBe('REPOSITORY_ACCESS_REVOKED');
    expect(ctx.queue.jobs).toEqual([]);
  });

  it('revokes when a different repository now answers to the same name', async () => {
    const repository = await connectAndSettle();
    // Deleted and created again under the same name: a new repository with a new ID.
    privateRepo.id += 1_000_000;

    const response = await start(agent, repository.id);

    expect(response.status).toBe(403);
    expect(ctx.queue.jobs).toEqual([]);
  });

  it('answers 502 and changes nothing when GitHub cannot be asked', async () => {
    const repository = await connectAndSettle();
    github.failWith('server-error');

    const response = await start(agent, repository.id);

    expect(response.status).toBe(502);
    expect(errorOf(response).code).toBe('GITHUB_UNAVAILABLE');
    const row = await ctx.db.repository.findUniqueOrThrow({ where: { id: repository.id } });
    expect(row.status).toBe('failed');
    expect(ctx.queue.jobs).toEqual([]);
  });
});

describe('GET /repositories/:repositoryId/index-runs', () => {
  it('lists the runs newest first', async () => {
    const repository = await connectAndSettle();
    const second = indexRunResponseSchema.parse((await start(agent, repository.id)).body).data;

    const response = await agent.get(runsPath(repository.id));

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const { data, meta } = indexRunsResponseSchema.parse(response.body);
    expect(data.map((run) => [run.id, run.trigger, run.status])).toEqual([
      [second.id, 'manual', 'queued'],
      [repository.latestRun?.id, 'initial', 'failed'],
    ]);
    expect(data[1]).toMatchObject({
      errorCode: 'INTERRUPTED',
      errorMessage: RUN_ERROR_MESSAGES.INTERRUPTED,
    });
    expect(meta).toEqual({ nextCursor: null });
  });

  it('pages through the runs with a cursor', async () => {
    const repository = await connectAndSettle();
    await ctx.db.indexRun.createMany({
      data: Array.from({ length: 4 }, () => ({
        repositoryId: repository.id,
        type: 'full' as const,
        trigger: 'manual' as const,
        status: 'completed' as const,
      })),
    });
    const all = (await ctx.db.indexRun.findMany({ orderBy: { id: 'desc' } })).map((run) => run.id);
    expect(all).toHaveLength(5);

    const first = indexRunsResponseSchema.parse(
      (await agent.get(runsPath(repository.id)).query({ limit: 2 })).body,
    );
    expect(first.data.map((run) => run.id)).toEqual(all.slice(0, 2));
    expect(first.meta.nextCursor).toBe(all[1]);

    const second = indexRunsResponseSchema.parse(
      (await agent.get(runsPath(repository.id)).query({ limit: 2, cursor: first.meta.nextCursor }))
        .body,
    );
    expect(second.data.map((run) => run.id)).toEqual(all.slice(2, 4));

    const third = indexRunsResponseSchema.parse(
      (await agent.get(runsPath(repository.id)).query({ limit: 2, cursor: second.meta.nextCursor }))
        .body,
    );
    expect(third.data.map((run) => run.id)).toEqual(all.slice(4));
    expect(third.meta.nextCursor).toBeNull();
  });

  it('does not show runs of another repository of the same user', async () => {
    const repository = await connectAndSettle();
    const other = await connectRepository(agent, { url: publicRepo.html_url });

    const { data } = indexRunsResponseSchema.parse((await agent.get(runsPath(other.id))).body);

    expect(data.map((run) => run.id)).toEqual([other.latestRun?.id]);
    expect(data.map((run) => run.id)).not.toContain(repository.latestRun?.id);
  });

  it.each([{ limit: 0 }, { limit: 101 }, { limit: 'many' }, { cursor: 'abc' }, { page: 2 }])(
    'rejects the query %j',
    async (query) => {
      const repository = await connectAndSettle();
      const response = await agent.get(runsPath(repository.id)).query(query);
      expect(response.status).toBe(400);
      expect(errorOf(response).code).toBe('VALIDATION_ERROR');
    },
  );
});

describe('GET /repositories/:repositoryId/index-runs/:runId', () => {
  it('returns the run with a summary of the files it recorded', async () => {
    github.push(
      privateRepo,
      await archiveOf({
        'src/a.ts': 'a\n',
        'src/b.ts': 'b\n',
        'README.md': '# Readme\n',
        '.env': 'SECRET=1\n',
        'logo.png': 'png',
        'icon.png': 'png',
        'node_modules/x/index.js': 'x\n',
        'node_modules/y/index.js': 'y\n',
        'node_modules/z/index.js': 'z\n',
      }),
    );
    const repository = await connectPrivate();
    const runId = repository.latestRun?.id ?? '';
    await orchestrator.run(runId, { finalAttempt: true });

    const response = await agent.get(`${runsPath(repository.id)}/${runId}`);

    expect(response.status).toBe(200);
    const { data } = indexRunDetailResponseSchema.parse(response.body);
    expect(data).toMatchObject({
      id: runId,
      status: 'completed',
      filesTotal: 9,
      filesProcessed: 9,
      filesChanged: 9,
      files: {
        indexable: 3,
        // Most frequent first.
        skipped: [
          { reason: 'excluded_directory', count: 3 },
          { reason: 'binary', count: 2 },
          { reason: 'secret_file', count: 1 },
        ],
      },
    });
    // A summary only: no paths, no content.
    expect(response.text).not.toContain('node_modules');
    expect(response.text).not.toContain('SECRET');
  });

  it('returns a failed run with its code and message, and an empty summary', async () => {
    const repository = await connectAndSettle();

    const response = await agent.get(
      `${runsPath(repository.id)}/${repository.latestRun?.id ?? ''}`,
    );

    expect(indexRunDetailResponseSchema.parse(response.body).data).toMatchObject({
      status: 'failed',
      errorCode: 'INTERRUPTED',
      errorMessage: RUN_ERROR_MESSAGES.INTERRUPTED,
      files: { indexable: 0, skipped: [] },
    });
  });

  it('answers 404 for a run that does not exist, or that belongs to another repository', async () => {
    const repository = await connectAndSettle();
    const other = await connectRepository(agent, { url: publicRepo.html_url });

    const unknown = await agent.get(`${runsPath(repository.id)}/${UNKNOWN_ID}`);
    expect(unknown.status).toBe(404);
    expect(errorOf(unknown)).toMatchObject({ code: 'NOT_FOUND', message: 'Index run not found' });

    // A real run, asked for through the wrong repository.
    const crossed = await agent.get(`${runsPath(repository.id)}/${other.latestRun?.id ?? ''}`);
    expect(crossed.status).toBe(404);
  });

  it('rejects a run ID that is not a UUID', async () => {
    const repository = await connectAndSettle();
    const response = await agent.get(`${runsPath(repository.id)}/not-a-uuid`);
    expect(response.status).toBe(400);
    expect(errorOf(response).code).toBe('VALIDATION_ERROR');
  });
});

describe('ownership', () => {
  it('gives another user 404 on every index-run route, and lets them change nothing', async () => {
    const repository = await connectAndSettle();
    const runId = repository.latestRun?.id ?? '';
    const stranger = await signIn(ctx.app, github, { user: HUBOT });

    const responses = [
      await start(stranger.agent, repository.id),
      await stranger.agent.get(runsPath(repository.id)),
      await stranger.agent.get(`${runsPath(repository.id)}/${runId}`),
    ];

    for (const response of responses) {
      expect(response.status).toBe(404);
      // Exactly what a repository that does not exist answers.
      expect(errorOf(response)).toMatchObject({
        code: 'NOT_FOUND',
        message: 'Repository not found',
      });
    }
    expect(ctx.queue.jobs).toEqual([]);
    expect(await ctx.db.indexRun.count()).toBe(1);

    const missing = await start(stranger.agent, UNKNOWN_ID);
    expect(missing.status).toBe(404);
    expect(errorOf(missing).message).toBe(errorOf(responses[0] as request.Response).message);
  });

  it('does not let another user use up a repository’s start budget', async () => {
    const repository = await connectAndSettle();
    const stranger = await signIn(ctx.app, github, { user: HUBOT });

    for (let attempt = 0; attempt < 12; attempt += 1) {
      expect((await start(stranger.agent, repository.id)).status).toBe(404);
    }

    expect((await start(agent, repository.id)).status).toBe(202);
  });

  it('requires a session on every index-run route', async () => {
    const repository = await connectAndSettle();
    const anonymous = request(ctx.app);

    const responses = [
      await anonymous.post(runsPath(repository.id)).set(CSRF_HEADERS).send({}),
      await anonymous.get(runsPath(repository.id)),
      await anonymous.get(`${runsPath(repository.id)}/${repository.latestRun?.id ?? ''}`),
    ];

    for (const response of responses) {
      expect(response.status).toBe(401);
      expect(errorOf(response).code).toBe('UNAUTHENTICATED');
    }
    expect(ctx.queue.jobs).toEqual([]);
  });

  it('rejects a repository ID that is not a UUID', async () => {
    const response = await start(agent, 'not-a-uuid');
    expect(response.status).toBe(400);
  });
});

describe('secrets', () => {
  it('writes no token to a response or to the log', async () => {
    const repository = await connectPrivate();
    const responses = [
      await start(agent, repository.id),
      await agent.get(runsPath(repository.id)),
      await agent.get(`${runsPath(repository.id)}/${repository.latestRun?.id ?? ''}`),
      await agent.get(`${REPOSITORIES}/${repository.id}`),
    ];

    const text = responses.map((response) => response.text).join('') + logLines.join('');
    expect(github.issuedTokens.length).toBeGreaterThan(0);
    for (const token of github.issuedTokens) {
      expect(text).not.toContain(token);
    }
  });
});
