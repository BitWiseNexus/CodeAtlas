import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
  createTestOrchestrator,
  createWorkerGithub,
  installationIdFor,
  type Agent,
} from '../../../test/indexing.js';
import { signIn } from '../../../test/signIn.js';
import { createLogger } from '../../lib/logger.js';
import { failRun } from '../../modules/indexing/runs.js';
import { createIndexingService } from '../../modules/indexing/service.js';
import { createMaintenanceProcessor } from './maintenance.js';

let ctx: TestContext;
let github: FakeGithub;
let agent: Agent;
let installation: FakeInstallation;
let repo: FakeRepository;
let tempRoot: string;
const logLines: string[] = [];

beforeAll(async () => {
  const logger = createLogger(
    { NODE_ENV: 'test', LOG_LEVEL: 'debug' },
    'worker',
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
  ctx.queue.jobs.length = 0;
  logLines.length = 0;
  github = createFakeGithub();
  repo = github.addRepository({ owner: 'octocat', name: 'secret-plans', private: true });
  installation = github.install({ account: OCTOCAT, repositories: [repo] });
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codeatlas-maintenance-test-'));
  ({ agent } = await signIn(ctx.app, github));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

afterAll(async () => {
  await ctx.close();
});

function processor() {
  const workerGithub = createWorkerGithub(ctx, github);
  return createMaintenanceProcessor({
    db: ctx.db,
    logger: ctx.logger,
    github: workerGithub,
    indexing: createIndexingService({
      db: ctx.db,
      logger: ctx.logger,
      queue: ctx.queue,
      github: workerGithub,
    }),
  });
}

/** Connects the repository and indexes it; returns its ID and the indexed commit. */
async function indexed(): Promise<{ repositoryId: string; head: string }> {
  const head = github.push(repo, await archiveOf({ 'src/a.ts': 'export const a = 1;\n' }));
  const repository = await connectRepository(agent, {
    installationId: await installationIdFor(agent, installation),
    githubRepoId: repo.id,
  });
  await createTestOrchestrator(ctx, github, { tempRoot }).run(repository.latestRun?.id ?? '', {
    finalAttempt: true,
  });
  ctx.queue.jobs.length = 0;
  return { repositoryId: repository.id, head };
}

function repositoryOf(repositoryId: string) {
  return ctx.db.repository.findUniqueOrThrow({ where: { id: repositoryId } });
}

describe('reconcile', () => {
  it('leaves a repository alone whose index is at the branch head', async () => {
    await indexed();

    expect(await processor().reconcile()).toMatchObject({ checked: 1, upToDate: 1, started: 0 });
    expect(ctx.queue.jobs).toEqual([]);
  });

  it('starts an incremental run for a repository that is behind, and defers a second one', async () => {
    const { repositoryId } = await indexed();
    const head = github.push(repo, await archiveOf({ 'src/a.ts': 'export const a = 2;\n' }));

    expect(await processor().reconcile()).toMatchObject({ checked: 1, started: 1 });
    const run = await ctx.db.indexRun.findFirstOrThrow({
      where: { repositoryId },
      orderBy: { id: 'desc' },
    });
    expect(run).toMatchObject({ type: 'incremental', trigger: 'reconcile', status: 'queued' });
    expect(ctx.queue.jobs).toEqual([{ runId: run.id, repositoryId }]);

    // The run has not happened yet: the commit is remembered for when it ends.
    expect(await processor().reconcile()).toMatchObject({ started: 0, deferred: 1 });
    expect((await repositoryOf(repositoryId)).pendingHeadSha).toBe(head);
    expect(ctx.queue.jobs).toHaveLength(1);
  });

  it('does not try again a commit whose run failed', async () => {
    const { repositoryId } = await indexed();
    github.push(repo, await archiveOf({ 'src/a.ts': 'export const a = 2;\n' }));
    await processor().reconcile();
    const run = await ctx.db.indexRun.findFirstOrThrow({
      where: { repositoryId },
      orderBy: { id: 'desc' },
    });
    await ctx.db.indexRun.update({
      where: { id: run.id },
      data: { headCommitSha: repo.heads.main ?? null },
    });
    await failRun(ctx.db, run.id, 'REPO_TOO_LARGE');
    ctx.queue.jobs.length = 0;

    expect(await processor().reconcile()).toMatchObject({ skipped: 1, started: 0 });
    expect(ctx.queue.jobs).toEqual([]);
  });

  it('skips a repository GitHub refuses, without marking its access as lost', async () => {
    const { repositoryId } = await indexed();
    github.uninstall(installation.id);

    expect(await processor().reconcile()).toMatchObject({ checked: 1, skipped: 1, started: 0 });
    expect((await repositoryOf(repositoryId)).status).toBe('ready');
  });

  it('counts repositories it could not ask GitHub about, and goes on', async () => {
    await indexed();
    github.failWith('network');

    expect(await processor().reconcile()).toMatchObject({ checked: 1, unreachable: 1 });
    github.failWith(null);
  });

  it('looks only at indexed repositories whose access is not revoked', async () => {
    const { repositoryId } = await indexed();
    await ctx.db.repository.update({
      where: { id: repositoryId },
      data: { status: 'access_revoked' },
    });
    const branchCalls = github.calls.branch;

    expect(await processor().reconcile()).toMatchObject({ checked: 0 });
    expect(github.calls.branch).toBe(branchCalls);
  });

  it('logs counts only, never which repositories they are', async () => {
    await indexed();
    github.push(repo, await archiveOf({ 'src/a.ts': 'export const a = 2;\n' }));
    logLines.length = 0;

    expect(await processor().reconcile()).toMatchObject({ started: 1 });

    const log = logLines.join('');
    expect(log).toContain('repositories reconciled with GitHub');
    expect(log).not.toContain('secret-plans');
    expect(log).not.toContain('octocat');
  });
});
