import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createFakeIndexQueue,
  createTestContext,
  resetDatabase,
  resetRedis,
  type TestContext,
} from '../../../test/context.js';
import { createFakeGithub, OCTOCAT, type FakeGithub } from '../../../test/fakeGithub.js';
import { connectRepository } from '../../../test/indexing.js';
import { signIn } from '../../../test/signIn.js';
import { TEMP_DIRECTORY_PREFIX } from './orchestrator.js';
import { recoverInterruptedRuns, sweepStaleSnapshots } from './recovery.js';
import { RUN_ERROR_MESSAGES } from './runs.js';

let ctx: TestContext;
let github: FakeGithub;

beforeAll(async () => {
  ctx = await createTestContext({ fetch: (...args) => github.fetch(...args) });
});

beforeEach(async () => {
  await resetDatabase(ctx.db);
  await resetRedis(ctx.redis);
  ctx.queue.jobs.length = 0;
  github = createFakeGithub();
});

afterAll(async () => {
  await ctx.close();
});

/** Connects two public repositories; each gets a queued run and a job. */
async function connectTwo() {
  const one = github.addRepository({ owner: 'octocat', name: 'one' });
  const two = github.addRepository({ owner: 'octocat', name: 'two' });
  github.install({ account: OCTOCAT, repositories: [one, two] });
  const { agent } = await signIn(ctx.app, github);
  return [
    await connectRepository(agent, { url: one.html_url }),
    await connectRepository(agent, { url: two.html_url }),
  ] as const;
}

describe('recoverInterruptedRuns', () => {
  it('ends active runs that have no job any more, and leaves the others to the queue', async () => {
    const [lost, queued] = await connectTwo();
    // The first repository's run was being worked on when the queue's data was lost.
    await ctx.db.indexRun.update({
      where: { id: lost.latestRun?.id ?? '' },
      data: { status: 'running', stage: 'fetching', startedAt: new Date() },
    });
    await ctx.db.repository.update({ where: { id: lost.id }, data: { status: 'indexing' } });
    ctx.queue.jobs.splice(0, 1);

    const ended = await recoverInterruptedRuns({
      db: ctx.db,
      queue: ctx.queue,
      logger: ctx.logger,
    });

    expect(ended).toBe(1);
    const run = await ctx.db.indexRun.findUniqueOrThrow({
      where: { id: lost.latestRun?.id ?? '' },
    });
    expect(run).toMatchObject({
      status: 'failed',
      stage: null,
      errorCode: 'INTERRUPTED',
      errorMessage: RUN_ERROR_MESSAGES.INTERRUPTED,
    });
    expect(run.finishedAt).not.toBeNull();
    // Not stuck in `indexing` for ever.
    expect(await ctx.db.repository.findUniqueOrThrow({ where: { id: lost.id } })).toMatchObject({
      status: 'failed',
    });

    expect(
      await ctx.db.indexRun.findUniqueOrThrow({ where: { id: queued.latestRun?.id ?? '' } }),
    ).toMatchObject({ status: 'queued', errorCode: null });
    expect(await ctx.db.repository.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({
      status: 'pending',
    });
  });

  it('puts a repository that was indexed before back to ready', async () => {
    const [repository] = await connectTwo();
    await ctx.db.indexRun.update({
      where: { id: repository.latestRun?.id ?? '' },
      data: { status: 'running' },
    });
    await ctx.db.repository.update({
      where: { id: repository.id },
      data: { status: 'indexing', indexedCommitSha: 'a'.repeat(40) },
    });
    ctx.queue.jobs.length = 0;

    await recoverInterruptedRuns({ db: ctx.db, queue: ctx.queue, logger: ctx.logger });

    expect(
      await ctx.db.repository.findUniqueOrThrow({ where: { id: repository.id } }),
    ).toMatchObject({ status: 'ready' });
  });

  it('touches nothing when every active run still has its job, and never a finished run', async () => {
    const [one, two] = await connectTwo();
    await ctx.db.indexRun.update({
      where: { id: two.latestRun?.id ?? '' },
      data: { status: 'completed', finishedAt: new Date() },
    });
    ctx.queue.jobs.splice(1, 1);
    const before = await ctx.db.indexRun.findMany({ orderBy: { id: 'asc' } });

    const ended = await recoverInterruptedRuns({
      db: ctx.db,
      queue: ctx.queue,
      logger: ctx.logger,
    });

    expect(ended).toBe(0);
    expect(await ctx.db.indexRun.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
    expect(one.latestRun?.status).toBe('queued');
  });

  it('hands a run that was being embedded over again instead of ending it', async () => {
    const [embedding, fetching] = await connectTwo();
    const embeddingRunId = embedding.latestRun?.id ?? '';
    // The index of the first is stored; its chunks were being embedded when Redis lost its data.
    await ctx.db.indexRun.update({
      where: { id: embeddingRunId },
      data: { status: 'running', stage: 'embedding', startedAt: new Date(), chunksTotal: 12 },
    });
    await ctx.db.repository.update({
      where: { id: embedding.id },
      data: { status: 'ready', indexedCommitSha: 'a'.repeat(40) },
    });
    await ctx.db.indexRun.update({
      where: { id: fetching.latestRun?.id ?? '' },
      data: { status: 'running', stage: 'fetching', startedAt: new Date() },
    });
    ctx.queue.jobs.length = 0;
    const embeddingQueue = createFakeIndexQueue();

    const ended = await recoverInterruptedRuns({
      db: ctx.db,
      queue: ctx.queue,
      embeddingQueue,
      logger: ctx.logger,
    });

    // Only the run that had not stored its index is lost.
    expect(ended).toBe(1);
    expect(embeddingQueue.jobs).toEqual([{ runId: embeddingRunId, repositoryId: embedding.id }]);
    expect(
      await ctx.db.indexRun.findUniqueOrThrow({ where: { id: embeddingRunId } }),
    ).toMatchObject({ status: 'running', stage: 'embedding', errorCode: null });

    // Its job exists now (waiting for quota, say): a second pass adds nothing.
    await recoverInterruptedRuns({
      db: ctx.db,
      queue: ctx.queue,
      embeddingQueue,
      logger: ctx.logger,
    });
    expect(embeddingQueue.jobs).toHaveLength(1);
  });

  it('ends a run in the embedding stage when this process embeds nothing', async () => {
    const [repository] = await connectTwo();
    await ctx.db.indexRun.update({
      where: { id: repository.latestRun?.id ?? '' },
      data: { status: 'running', stage: 'embedding' },
    });
    await ctx.db.repository.update({
      where: { id: repository.id },
      data: { status: 'ready', indexedCommitSha: 'a'.repeat(40) },
    });
    ctx.queue.jobs.length = 0;

    // No embedding queue: the key was removed from the configuration, say.
    await recoverInterruptedRuns({ db: ctx.db, queue: ctx.queue, logger: ctx.logger });

    expect(
      await ctx.db.indexRun.findUniqueOrThrow({ where: { id: repository.latestRun?.id ?? '' } }),
    ).toMatchObject({ status: 'failed', errorCode: 'INTERRUPTED' });
    expect(
      await ctx.db.repository.findUniqueOrThrow({ where: { id: repository.id } }),
    ).toMatchObject({ status: 'ready' });
  });

  it('lets a new run start once the interrupted one is ended', async () => {
    const [repository] = await connectTwo();
    ctx.queue.jobs.length = 0;
    await recoverInterruptedRuns({ db: ctx.db, queue: ctx.queue, logger: ctx.logger });

    // The slot for the one active run is free again.
    await expect(
      ctx.db.indexRun.create({
        data: { repositoryId: repository.id, type: 'full', trigger: 'manual' },
      }),
    ).resolves.toMatchObject({ status: 'queued' });
  });
});

describe('the database rule behind "one active run"', () => {
  it('refuses a second queued or running run for a repository, and allows any number of finished ones', async () => {
    const [repository] = await connectTwo();
    const data = { repositoryId: repository.id, type: 'full', trigger: 'manual' } as const;

    await expect(ctx.db.indexRun.create({ data })).rejects.toMatchObject({ code: 'P2002' });
    await expect(
      ctx.db.indexRun.create({ data: { ...data, status: 'running' } }),
    ).rejects.toMatchObject({ code: 'P2002' });
    await ctx.db.indexRun.create({ data: { ...data, status: 'completed' } });
    await ctx.db.indexRun.create({ data: { ...data, status: 'failed' } });
    await ctx.db.indexRun.create({ data: { ...data, status: 'cancelled' } });
  });
});

describe('sweepStaleSnapshots', () => {
  let root: string;
  const HOUR = 60 * 60 * 1000;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'codeatlas-sweep-test-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function makeDirectory(name: string, ageMs: number): Promise<void> {
    const directory = path.join(root, name);
    await mkdir(directory);
    await writeFile(path.join(directory, '1'), 'content');
    const when = new Date(Date.now() - ageMs);
    await utimes(directory, when, when);
  }

  it('removes old snapshot directories and nothing else', async () => {
    await makeDirectory(`${TEMP_DIRECTORY_PREFIX}old`, 7 * HOUR);
    await makeDirectory(`${TEMP_DIRECTORY_PREFIX}older`, 48 * HOUR);
    // May belong to a run in progress in another worker.
    await makeDirectory(`${TEMP_DIRECTORY_PREFIX}fresh`, 5 * 60 * 1000);
    // Somebody else's directory, however old.
    await makeDirectory('other-program-cache', 48 * HOUR);
    // A file that happens to carry the prefix.
    const file = path.join(root, `${TEMP_DIRECTORY_PREFIX}file`);
    await writeFile(file, 'x');
    await utimes(file, new Date(0), new Date(0));

    const removed = await sweepStaleSnapshots(ctx.logger, root);

    expect(removed).toBe(2);
    expect((await readdir(root)).sort()).toEqual([
      `${TEMP_DIRECTORY_PREFIX}file`,
      `${TEMP_DIRECTORY_PREFIX}fresh`,
      'other-program-cache',
    ]);
  });

  it('returns zero for a directory that does not exist', async () => {
    expect(await sweepStaleSnapshots(ctx.logger, path.join(root, 'missing'))).toBe(0);
  });
});
