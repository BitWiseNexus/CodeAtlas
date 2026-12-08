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
import { revokeAccess } from '../../modules/repositories/access.js';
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

const DAY_MS = 24 * 60 * 60 * 1000;

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * DAY_MS);
}

/** Revokes the repository's access as of `days` ago. */
async function revokedDaysAgo(repositoryId: string, days: number): Promise<void> {
  await revokeAccess(ctx.db, ctx.logger, [repositoryId], 'installation_deleted');
  await ctx.db.repository.update({
    where: { id: repositoryId },
    data: { accessRevokedAt: daysAgo(days) },
  });
}

/** A chat session with one question in it. */
async function chatAbout(repositoryId: string): Promise<void> {
  const repository = await repositoryOf(repositoryId);
  await ctx.db.chatSession.create({
    data: {
      userId: repository.userId,
      repositoryId,
      title: 'What does a do?',
      messages: { create: { role: 'user', content: 'What does a do?', status: 'complete' } },
    },
  });
}

async function storedFor(repositoryId: string) {
  const where = { repositoryId };
  return {
    files: await ctx.db.file.count({ where }),
    symbols: await ctx.db.codeSymbol.count({ where }),
    chunks: await ctx.db.codeChunk.count({ where }),
    chatSessions: await ctx.db.chatSession.count({ where }),
    artifacts: await ctx.db.aiArtifact.count({ where }),
    chatMessages: await ctx.db.chatMessage.count({ where: { session: { repositoryId } } }),
    runs: await ctx.db.indexRun.count({ where }),
  };
}

describe('purge', () => {
  it('deletes the index and chats of a repository revoked more than seven days ago, and keeps the row and its runs', async () => {
    const { repositoryId } = await indexed();
    await chatAbout(repositoryId);
    await ctx.db.aiArtifact.create({
      data: {
        repositoryId,
        type: 'architecture_diagram',
        title: 'Architecture',
        format: 'mermaid',
        content: 'flowchart LR',
        status: 'ready',
      },
    });
    const before = await storedFor(repositoryId);
    expect(before.files).toBeGreaterThan(0);
    expect(before.chunks).toBeGreaterThan(0);
    await revokedDaysAgo(repositoryId, 8);

    expect(await processor().purge()).toMatchObject({ repositoriesPurged: 1 });

    expect(await storedFor(repositoryId)).toEqual({
      files: 0,
      symbols: 0,
      chunks: 0,
      chatSessions: 0,
      artifacts: 0,
      chatMessages: 0,
      runs: before.runs,
    });
    expect(await repositoryOf(repositoryId)).toMatchObject({
      status: 'access_revoked',
      indexedCommitSha: null,
      lastIndexedAt: null,
      embeddingModel: null,
      fileCount: 0,
      symbolCount: 0,
      chunkCount: 0,
    });
    const purged = await ctx.db.activityEvent.findMany({
      where: { repositoryId, type: 'repository.purged' },
    });
    expect(purged.map((event) => event.data)).toEqual([
      { files: before.files, chatSessions: 1, artifacts: 1 },
    ]);

    // Nothing is left to delete, so the next purge leaves it alone.
    expect(await processor().purge()).toMatchObject({ repositoriesPurged: 0 });
    expect(
      await ctx.db.activityEvent.count({ where: { repositoryId, type: 'repository.purged' } }),
    ).toBe(1);
  });

  it('keeps a repository revoked less than seven days ago, and one whose access is fine', async () => {
    const { repositoryId } = await indexed();
    await revokedDaysAgo(repositoryId, 6);
    const other = github.addRepository({ owner: 'octocat', name: 'other' });
    github.push(other, await archiveOf({ 'b.ts': 'export const b = 1;\n' }));
    const ready = await connectRepository(agent, { url: 'https://github.com/octocat/other' });
    await createTestOrchestrator(ctx, github, { tempRoot }).run(ready.latestRun?.id ?? '', {
      finalAttempt: true,
    });

    expect(await processor().purge()).toMatchObject({ repositoriesPurged: 0 });
    expect((await storedFor(repositoryId)).files).toBeGreaterThan(0);
    expect((await storedFor(ready.id)).files).toBeGreaterThan(0);
  });

  it('leaves a revoked repository for the next purge while a run of it is active', async () => {
    const { repositoryId } = await indexed();
    await revokedDaysAgo(repositoryId, 8);
    await ctx.db.indexRun.updateMany({ where: { repositoryId }, data: { status: 'running' } });

    expect(await processor().purge()).toMatchObject({
      repositoriesPurged: 0,
      repositoriesDeferred: 1,
    });
    expect((await storedFor(repositoryId)).files).toBeGreaterThan(0);
  });

  it('deletes webhook deliveries after 30 days, AI usage after 90 and activity after 180', async () => {
    const { repositoryId } = await indexed();
    await ctx.db.webhookDelivery.createMany({
      data: [
        { deliveryId: 'old', event: 'push', status: 'processed', receivedAt: daysAgo(31) },
        { deliveryId: 'recent', event: 'push', status: 'processed', receivedAt: daysAgo(29) },
      ],
    });
    await ctx.db.aiUsage.createMany({
      data: [91, 89].map((days) => ({
        feature: 'embedding',
        model: 'embedding-model',
        success: true,
        createdAt: daysAgo(days),
      })),
    });
    await ctx.db.activityEvent.deleteMany();
    await ctx.db.activityEvent.createMany({
      data: [181, 179].map((days) => ({
        repositoryId,
        type: 'index.completed',
        createdAt: daysAgo(days),
      })),
    });

    expect(await processor().purge()).toMatchObject({
      webhookDeliveries: 1,
      aiUsage: 1,
      activityEvents: 1,
    });
    expect(
      (await ctx.db.webhookDelivery.findMany()).map((delivery) => delivery.deliveryId),
    ).toEqual(['recent']);
    expect(await ctx.db.aiUsage.count()).toBe(1);
    expect(await ctx.db.activityEvent.count()).toBe(1);
  });

  it('logs counts only, never which repositories they are', async () => {
    const { repositoryId } = await indexed();
    await revokedDaysAgo(repositoryId, 8);
    logLines.length = 0;

    await processor().purge();

    const log = logLines.join('');
    expect(log).toContain('expired data purged');
    expect(log).not.toContain(repositoryId);
    expect(log).not.toContain('secret-plans');
  });
});
