import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { indexRunResponseSchema } from '@codeatlas/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildArchive } from '../../../test/archives.js';
import {
  createFakeIndexQueue,
  createTestContext,
  CSRF_HEADERS,
  resetDatabase,
  resetRedis,
  type FakeIndexQueue,
  type TestContext,
} from '../../../test/context.js';
import { createFakeAiProvider, fakeEmbedding, type FakeAiProvider } from '../../../test/fakeAi.js';
import {
  createFakeGithub,
  OCTOCAT,
  type FakeGithub,
  type FakeInstallation,
  type FakeRepository,
} from '../../../test/fakeGithub.js';
import {
  connectRepository,
  createTestAi,
  createTestOrchestrator,
  installationIdFor,
  REPOSITORIES,
  type Agent,
} from '../../../test/indexing.js';
import { signIn } from '../../../test/signIn.js';
import type { Ai } from '../../ai/index.js';
import { nextPacificMidnight } from '../../ai/pacific.js';
import { createLogger } from '../../lib/logger.js';
import type { IndexOrchestrator } from '../../modules/indexing/orchestrator.js';
import {
  createEmbedChunksProcessor,
  RetryableEmbeddingError,
  type EmbedChunksProcessor,
} from './embedChunks.js';

const GREET = [
  'export function greet(name: string): string {',
  "  return 'a-greeting-nobody-may-log ' + name;",
  '}',
  '',
  'export function farewell(name: string): string {',
  "  return 'goodbye ' + name;",
  '}',
  '',
].join('\n');

const SNAPSHOT: Record<string, string> = {
  'src/greet.ts': GREET,
  'src/math.ts': [
    'export function add(a: number, b: number): number {',
    '  return a + b;',
    '}',
    '',
    'export function multiply(a: number, b: number): number {',
    '  return a * b;',
    '}',
    '',
  ].join('\n'),
  'src/session.ts': [
    'export class SessionStore {',
    '  refreshToken(id: string): string {',
    '    return id;',
    '  }',
    '}',
    '',
  ].join('\n'),
  'tools/build.py': 'def build(target):\n    return target\n',
  'README.md': '# Sample\n\nA sample repository.\n',
};

const provider = createFakeAiProvider();
const logLines: string[] = [];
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

let ctx: TestContext;
let github: FakeGithub;
let tempRoot: string;
let agent: Agent;
let installation: FakeInstallation;
let repo: FakeRepository;
let privateRepo: FakeRepository;

/** The AI client of the worker, with the default limits. */
let ai: Ai;
/** Stands in for the embedding queue: remembers what it was handed and runs nothing. */
let embeddingQueue: FakeIndexQueue;
let orchestrator: IndexOrchestrator;
let processor: EmbedChunksProcessor;

function orchestratorFor(client: Ai): IndexOrchestrator {
  return createTestOrchestrator(ctx, github, {
    tempRoot,
    logger,
    embedding: {
      model: client.embedding.model,
      dimensions: client.embedding.dimensions,
      enqueue: (job) => embeddingQueue.enqueue(job),
    },
  });
}

beforeAll(async () => {
  ctx = await createTestContext({
    fetch: (...args) => github.fetch(...args),
    logger,
    aiProvider: provider,
  });
});

beforeEach(async () => {
  await resetDatabase(ctx.db);
  await resetRedis(ctx.redis);
  logLines.length = 0;
  ctx.queue.jobs.length = 0;
  provider.reset();

  github = createFakeGithub();
  repo = github.addRepository({ owner: 'octocat', name: 'sample', private: false });
  privateRepo = github.addRepository({ owner: 'octocat', name: 'secret', private: true });
  installation = github.install({ account: OCTOCAT, repositories: [repo, privateRepo] });

  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codeatlas-embed-test-'));
  ai = createTestAi(ctx, provider, { logger });
  embeddingQueue = createFakeIndexQueue();
  orchestrator = orchestratorFor(ai);
  processor = createEmbedChunksProcessor({ db: ctx.db, logger, ai });
  ({ agent } = await signIn(ctx.app, github));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

afterAll(async () => {
  await ctx.close();
});

function snapshot(files: Record<string, string>): Promise<Buffer> {
  return buildArchive(
    Object.entries(files).map(([filePath, content]) => ({ path: filePath, content })),
  );
}

/** Connects a repository and stores its first index; the embedding job is not run. */
async function indexOnce(
  options: {
    target?: FakeRepository;
    files?: Record<string, string>;
    acknowledged?: boolean;
    runner?: IndexOrchestrator;
  } = {},
) {
  const target = options.target ?? repo;
  github.push(target, await snapshot(options.files ?? SNAPSHOT));
  const repository = await connectRepository(agent, {
    installationId: await installationIdFor(agent, installation),
    githubRepoId: target.id,
    ...(options.acknowledged === undefined
      ? {}
      : { aiProcessingAcknowledged: options.acknowledged }),
  });
  const runId = repository.latestRun?.id ?? '';
  await (options.runner ?? orchestrator).run(runId, { finalAttempt: false });
  return { repositoryId: repository.id, runId, job: { runId, repositoryId: repository.id } };
}

/** Pushes a new snapshot and stores its index with a run started by hand. */
async function indexAgain(
  repositoryId: string,
  files: Record<string, string>,
  runner: IndexOrchestrator = orchestrator,
) {
  github.push(repo, await snapshot(files));
  const response = await agent
    .post(`${REPOSITORIES}/${repositoryId}/index-runs`)
    .set(CSRF_HEADERS)
    .send({});
  const runId = indexRunResponseSchema.parse(response.body).data.id;
  await runner.run(runId, { finalAttempt: true });
  return { runId, job: { runId, repositoryId } };
}

interface ChunkState {
  id: string;
  path: string;
  content: string;
  embedded: boolean;
  embeddingModel: string | null;
  embeddingError: string | null;
  embeddedAt: Date | null;
}

/** What is stored about the vectors of a repository's chunks, in file order. */
function chunksOf(repositoryId: string): Promise<ChunkState[]> {
  return ctx.db.$queryRaw<ChunkState[]>`
    SELECT c.id::text AS id, f.path, c.content, c.embedding IS NOT NULL AS embedded,
           c.embedding_model AS "embeddingModel", c.embedding_error AS "embeddingError",
           c.embedded_at AS "embeddedAt"
    FROM code_chunks AS c JOIN files AS f ON f.id = c.file_id
    WHERE c.repository_id = ${repositoryId}::uuid
    ORDER BY f.path, c.start_line`;
}

function runOf(runId: string) {
  return ctx.db.indexRun.findUniqueOrThrow({ where: { id: runId } });
}

function repositoryOf(repositoryId: string) {
  return ctx.db.repository.findUniqueOrThrow({ where: { id: repositoryId } });
}

async function completedEvents(repositoryId: string) {
  const events = await ctx.db.activityEvent.findMany({
    where: { repositoryId, type: 'index.completed' },
    orderBy: { id: 'asc' },
  });
  return events.map((event) => event.data);
}

/** Lets a new minute and a new day begin for the AI budget, without touching sessions. */
async function forgetAiBudget(): Promise<void> {
  const keys = await ctx.redis.keys('ai:limit:*');
  if (keys.length > 0) {
    await ctx.redis.del(...keys);
  }
}

describe('handing an index run over for embedding', () => {
  it('keeps the run active in the embedding stage while the repository is already usable', async () => {
    const { repositoryId, runId, job } = await indexOnce();

    const chunks = await chunksOf(repositoryId);
    expect(chunks.length).toBeGreaterThan(4);
    expect(chunks.every((chunk) => !chunk.embedded)).toBe(true);
    expect(await runOf(runId)).toMatchObject({
      status: 'running',
      stage: 'embedding',
      chunksTotal: chunks.length,
      chunksEmbedded: 0,
      waitingUntil: null,
      finishedAt: null,
    });
    expect(await repositoryOf(repositoryId)).toMatchObject({
      status: 'ready',
      chunkCount: chunks.length,
      embeddingModel: 'gemini-embedding-2',
      embeddingDimensions: 768,
    });
    expect(embeddingQueue.jobs).toEqual([job]);
    // The run is not over, so nothing says it is.
    expect(await completedEvents(repositoryId)).toEqual([]);
    expect(provider.embedCalls).toEqual([]);
  });

  it('shows the stage and the progress through the API', async () => {
    const { repositoryId, runId } = await indexOnce();

    const response = await agent.get(`${REPOSITORIES}/${repositoryId}/index-runs/${runId}`);

    const { data } = indexRunResponseSchema.parse(response.body);
    expect(data).toMatchObject({
      status: 'running',
      stage: 'embedding',
      chunksEmbedded: 0,
      waitingUntil: null,
    });
    expect(data.chunksTotal).toBeGreaterThan(4);
  });

  it('only hands the run over again when the index job is run a second time', async () => {
    const { runId, job } = await indexOnce();
    const downloads = github.calls.download;

    await orchestrator.run(runId, { finalAttempt: false });

    expect(embeddingQueue.jobs).toEqual([job, job]);
    expect(github.calls.download).toBe(downloads);
    expect(await runOf(runId)).toMatchObject({ status: 'running', stage: 'embedding' });
  });

  it('fails the run but keeps the index when the embedding queue does not take it', async () => {
    embeddingQueue.failEnqueue(true);

    const { repositoryId, runId } = await indexOnce();

    expect(await runOf(runId)).toMatchObject({
      status: 'failed',
      stage: null,
      errorCode: 'QUEUE_UNAVAILABLE',
    });
    expect(await repositoryOf(repositoryId)).toMatchObject({ status: 'ready' });
    expect((await chunksOf(repositoryId)).length).toBeGreaterThan(4);
  });

  it('ends the run at once when no AI service is configured', async () => {
    const plain = createTestOrchestrator(ctx, github, { tempRoot, logger });

    const { repositoryId, runId } = await indexOnce({ runner: plain });

    expect(await runOf(runId)).toMatchObject({ status: 'completed', stage: null, chunksTotal: 0 });
    expect(await repositoryOf(repositoryId)).toMatchObject({
      embeddingModel: null,
      embeddingDimensions: null,
    });
    expect(await completedEvents(repositoryId)).toMatchObject([{ embedded: 0 }]);
    expect(embeddingQueue.jobs).toEqual([]);
  });
});

describe('embedding the chunks of a run', () => {
  it('gives every chunk a vector and completes the run', async () => {
    const { repositoryId, runId, job } = await indexOnce();

    expect(await processor.process(job, { finalAttempt: false })).toEqual({ state: 'done' });

    const chunks = await chunksOf(repositoryId);
    for (const chunk of chunks) {
      expect(chunk).toMatchObject({
        embedded: true,
        embeddingModel: 'gemini-embedding-2',
        embeddingError: null,
      });
      expect(chunk.embeddedAt).toBeInstanceOf(Date);
    }
    const run = await runOf(runId);
    expect(run).toMatchObject({
      status: 'completed',
      stage: null,
      chunksTotal: chunks.length,
      chunksEmbedded: chunks.length,
      waitingUntil: null,
      errorCode: null,
    });
    expect(run.finishedAt).toBeInstanceOf(Date);
    expect(await completedEvents(repositoryId)).toMatchObject([
      { runId, chunks: chunks.length, embedded: chunks.length },
    ]);
    // One request was enough for so few chunks.
    expect(provider.embedCalls).toHaveLength(1);
    expect(provider.embedCalls[0]).toMatchObject({ model: 'gemini-embedding-2', dimensions: 768 });
    expect(provider.embedCalls[0]?.texts).toHaveLength(chunks.length);
  });

  it('sends each chunk with where it is from, its header and its code', async () => {
    const { job } = await indexOnce();
    await processor.process(job, { finalAttempt: false });

    const texts = provider.embeddedTexts();
    expect(texts.find((text) => text.includes('function farewell'))).toBe(
      [
        'title: src/greet.ts > farewell (function) | text: ',
        '// File: src/greet.ts',
        '// Symbol: farewell (exported function)',
        '// Signature: function farewell(name: string): string',
        'export function farewell(name: string): string {',
        "  return 'goodbye ' + name;",
        '}',
      ].join('\n'),
    );
    expect(texts.some((text) => text.startsWith('title: README.md | text: \n'))).toBe(true);
    expect(
      texts.some((text) =>
        text.startsWith('title: src/session.ts > SessionStore (class) | text: '),
      ),
    ).toBe(true);
  });

  it('stores the vector the service returned for the chunk', async () => {
    const { repositoryId, job } = await indexOnce();
    await processor.process(job, { finalAttempt: false });

    const text = provider.embeddedTexts().find((sent) => sent.includes('function farewell')) ?? '';
    const expected = `[${fakeEmbedding(text).join(',')}]`;
    const rows = await ctx.db.$queryRaw<{ content: string; similarity: number }[]>`
      SELECT content, (1 - (embedding <=> ${expected}::vector))::float8 AS similarity
      FROM code_chunks WHERE repository_id = ${repositoryId}::uuid
      ORDER BY embedding <=> ${expected}::vector`;

    expect(rows[0]?.content).toContain('function farewell');
    expect(rows[0]?.similarity).toBeCloseTo(1, 5);
    expect(rows[1]?.similarity).toBeLessThan(0.99);
  });

  it('records the use of the AI service for the repository', async () => {
    const { repositoryId, job } = await indexOnce();
    await processor.process(job, { finalAttempt: false });

    expect(await ctx.db.aiUsage.findMany()).toMatchObject([
      {
        feature: 'embedding',
        model: 'gemini-embedding-2',
        repositoryId,
        userId: null,
        success: true,
      },
    ]);
  });

  it('works through more chunks than fit one request', async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 40; index += 1) {
      files[`src/unit${String(index)}.ts`] =
        `export function unit${String(index)}(): number {\n  return ${String(index)};\n}\n`;
    }
    const { repositoryId, runId, job } = await indexOnce({ files });

    expect(await processor.process(job, { finalAttempt: false })).toEqual({ state: 'done' });

    const chunks = await chunksOf(repositoryId);
    expect(chunks).toHaveLength(40);
    expect(chunks.every((chunk) => chunk.embedded)).toBe(true);
    expect(provider.embedCalls.map((call) => call.texts.length)).toEqual([32, 8]);
    expect(await runOf(runId)).toMatchObject({ status: 'completed', chunksEmbedded: 40 });
  });

  it('does nothing when it is run again after the run has ended', async () => {
    const { job } = await indexOnce();
    await processor.process(job, { finalAttempt: false });
    const calls = provider.embedCalls.length;

    expect(await processor.process(job, { finalAttempt: false })).toEqual({ state: 'done' });

    expect(provider.embedCalls).toHaveLength(calls);
  });

  it('writes numbers to the log and nothing of the code', async () => {
    const { job } = await indexOnce();
    await processor.process(job, { finalAttempt: false });

    const logged = logLines.join('');
    expect(logged).toContain('index run completed');
    expect(logged).not.toContain('a-greeting-nobody-may-log');
    expect(logged).not.toContain('function farewell');
  });
});

describe('not embedding the same text twice', () => {
  it('sends one text for chunks with the same content', async () => {
    const { repositoryId, job } = await indexOnce();
    const before = await chunksOf(repositoryId);
    const [first, second] = before;
    await ctx.db.$executeRaw`
      UPDATE code_chunks SET content_hash = 'the-same-text'
      WHERE id IN (${first?.id}::uuid, ${second?.id}::uuid)`;

    await processor.process(job, { finalAttempt: false });

    expect(provider.embeddedTexts()).toHaveLength(before.length - 1);
    expect((await chunksOf(repositoryId)).every((chunk) => chunk.embedded)).toBe(true);
  });

  it('embeds only what changed when the repository is indexed again', async () => {
    const { repositoryId, job } = await indexOnce();
    await processor.process(job, { finalAttempt: false });
    const before = await chunksOf(repositoryId);
    provider.reset();

    const again = await indexAgain(repositoryId, {
      ...SNAPSHOT,
      'src/greet.ts': GREET.replace("'goodbye '", "'so long '"),
    });

    // Only the function that changed is left; its neighbour in the same file kept its vector.
    expect(await runOf(again.runId)).toMatchObject({
      status: 'running',
      stage: 'embedding',
      chunksTotal: 1,
    });
    expect(await processor.process(again.job, { finalAttempt: false })).toEqual({ state: 'done' });
    expect(provider.embeddedTexts()).toHaveLength(1);
    expect(provider.embeddedTexts()[0]).toContain("'so long '");

    const after = await chunksOf(repositoryId);
    expect(after).toHaveLength(before.length);
    expect(after.every((chunk) => chunk.embedded)).toBe(true);
    const greet = (chunks: ChunkState[]) =>
      chunks.find((chunk) => chunk.content.includes('function greet'));
    // A new row, because its file was parsed again, with the vector made the first time.
    expect(greet(after)?.id).not.toBe(greet(before)?.id);
    expect(greet(after)?.embeddedAt).toEqual(greet(before)?.embeddedAt);
    expect(await completedEvents(repositoryId)).toMatchObject([
      { embedded: before.length },
      { runId: again.runId, embedded: 1 },
    ]);
  });

  it('calls nothing when nothing changed', async () => {
    const { repositoryId, job } = await indexOnce();
    await processor.process(job, { finalAttempt: false });
    provider.reset();
    embeddingQueue.jobs.length = 0;

    const again = await indexAgain(repositoryId, SNAPSHOT);

    expect(await runOf(again.runId)).toMatchObject({ status: 'completed', chunksTotal: 0 });
    expect(embeddingQueue.jobs).toEqual([]);
    expect(provider.embedCalls).toEqual([]);
    expect((await chunksOf(repositoryId)).every((chunk) => chunk.embedded)).toBe(true);
  });

  it('embeds everything again when the embedding model was changed', async () => {
    const { repositoryId, job } = await indexOnce();
    await processor.process(job, { finalAttempt: false });
    const total = (await chunksOf(repositoryId)).length;
    provider.reset();

    const other = createTestAi(ctx, provider, {
      logger,
      env: { GEMINI_EMBEDDING_MODEL: 'another-embedding-model' },
    });
    const again = await indexAgain(repositoryId, SNAPSHOT, orchestratorFor(other));

    expect(await runOf(again.runId)).toMatchObject({ stage: 'embedding', chunksTotal: total });
    expect((await chunksOf(repositoryId)).every((chunk) => !chunk.embedded)).toBe(true);

    await createEmbedChunksProcessor({ db: ctx.db, logger, ai: other }).process(again.job, {
      finalAttempt: false,
    });

    expect(provider.embedCalls.map((call) => call.model)).toEqual(['another-embedding-model']);
    const chunks = await chunksOf(repositoryId);
    expect(chunks.every((chunk) => chunk.embeddingModel === 'another-embedding-model')).toBe(true);
    expect(await repositoryOf(repositoryId)).toMatchObject({
      embeddingModel: 'another-embedding-model',
    });
  });
});

describe('private code and the agreement to AI processing', () => {
  it('sends nothing of a private repository whose owner has not agreed', async () => {
    const { repositoryId, runId } = await indexOnce({ target: privateRepo });

    expect(await runOf(runId)).toMatchObject({ status: 'completed', chunksTotal: 0 });
    expect(embeddingQueue.jobs).toEqual([]);
    expect(provider.embedCalls).toEqual([]);
    expect((await chunksOf(repositoryId)).every((chunk) => !chunk.embedded)).toBe(true);
  });

  it('embeds a private repository whose owner has agreed', async () => {
    const { repositoryId, job } = await indexOnce({ target: privateRepo, acknowledged: true });

    await processor.process(job, { finalAttempt: false });

    expect((await chunksOf(repositoryId)).every((chunk) => chunk.embedded)).toBe(true);
  });

  it('sends nothing when the agreement is withdrawn before the job runs', async () => {
    const { repositoryId, runId, job } = await indexOnce({
      target: privateRepo,
      acknowledged: true,
    });
    const withdrawn = await agent
      .patch(`${REPOSITORIES}/${repositoryId}`)
      .set(CSRF_HEADERS)
      .send({ aiProcessingAcknowledged: false });
    expect(withdrawn.status).toBe(200);

    expect(await processor.process(job, { finalAttempt: false })).toEqual({ state: 'done' });

    expect(provider.embedCalls).toEqual([]);
    // The index itself is complete, and the run says so.
    expect(await runOf(runId)).toMatchObject({ status: 'completed', chunksEmbedded: 0 });
  });

  it('stops after the batch in hand when the agreement is withdrawn while the job runs', async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 40; index += 1) {
      files[`src/unit${String(index)}.ts`] =
        `export function unit${String(index)}(): number {\n  return ${String(index)};\n}\n`;
    }
    const { repositoryId, runId, job } = await indexOnce({
      target: privateRepo,
      acknowledged: true,
      files,
    });
    // The owner withdraws while the first request is with the AI service.
    const withdrawing: FakeAiProvider = {
      ...provider,
      embed: async (request) => {
        const vectors = await provider.embed(request);
        await ctx.db.repository.update({
          where: { id: repositoryId },
          data: { aiProcessingAckAt: null },
        });
        return vectors;
      },
    };
    const client = createTestAi(ctx, withdrawing, { logger });

    const outcome = await createEmbedChunksProcessor({ db: ctx.db, logger, ai: client }).process(
      job,
      { finalAttempt: false },
    );

    expect(outcome).toEqual({ state: 'done' });
    expect(provider.embedCalls.map((call) => call.texts.length)).toEqual([32]);
    expect((await chunksOf(repositoryId)).filter((chunk) => chunk.embedded)).toHaveLength(32);
    expect(await runOf(runId)).toMatchObject({ status: 'completed', chunksEmbedded: 32 });
  });
});

describe('when the quota is used up', () => {
  it('embeds what the day still allows, then waits for the reset and says until when', async () => {
    // Five requests a day, of which background work may use four.
    const tight = createTestAi(ctx, provider, { logger, env: { GEMINI_EMBED_RPD: '5' } });
    const { repositoryId, runId, job } = await indexOnce();
    const total = (await chunksOf(repositoryId)).length;
    const midnight = nextPacificMidnight(new Date());

    const outcome = await createEmbedChunksProcessor({ db: ctx.db, logger, ai: tight }).process(
      job,
      { finalAttempt: false },
    );

    expect(outcome).toEqual({ state: 'waiting', until: midnight });
    expect(provider.embeddedTexts()).toHaveLength(4);
    expect((await chunksOf(repositoryId)).filter((chunk) => chunk.embedded)).toHaveLength(4);
    expect(await runOf(runId)).toMatchObject({
      status: 'running',
      stage: 'embedding',
      chunksTotal: total,
      chunksEmbedded: 4,
      waitingUntil: midnight,
    });

    // The API shows it, so the page can say why nothing moves.
    const shown = await agent.get(`${REPOSITORIES}/${repositoryId}/index-runs/${runId}`);
    expect(indexRunResponseSchema.parse(shown.body).data).toMatchObject({
      stage: 'embedding',
      chunksEmbedded: 4,
      waitingUntil: midnight.toISOString(),
    });

    // The next day the job is run again and goes on where it stopped.
    await forgetAiBudget();
    expect(await processor.process(job, { finalAttempt: false })).toEqual({ state: 'done' });
    expect(provider.embeddedTexts()).toHaveLength(total);
    expect(await runOf(runId)).toMatchObject({
      status: 'completed',
      chunksEmbedded: total,
      waitingUntil: null,
    });
  });

  it('waits as long as the service asks when the service itself refuses', async () => {
    const { runId, job } = await indexOnce();
    provider.fail('rate_limited', { retryAfterMs: 90_000 });
    const before = Date.now();

    const outcome = await processor.process(job, { finalAttempt: false });

    expect(outcome.state).toBe('waiting');
    const until = outcome.state === 'waiting' ? outcome.until.getTime() : 0;
    expect(until).toBeGreaterThanOrEqual(before + 90_000);
    expect(until).toBeLessThan(Date.now() + 91_000);
    expect(await runOf(runId)).toMatchObject({
      status: 'running',
      stage: 'embedding',
      chunksEmbedded: 0,
      waitingUntil: new Date(until),
    });

    // Asked again too early, it waits again without calling the service.
    const again = await processor.process(job, { finalAttempt: false });
    expect(again.state).toBe('waiting');
    expect(provider.embedCalls).toHaveLength(1);

    await forgetAiBudget();
    expect(await processor.process(job, { finalAttempt: false })).toEqual({ state: 'done' });
    expect(await runOf(runId)).toMatchObject({ status: 'completed', waitingUntil: null });
  });
});

describe('when the AI service fails', () => {
  it('asks for another attempt while the service cannot be reached', async () => {
    const { runId, job } = await indexOnce();
    provider.fail('unavailable', { times: Infinity });

    await expect(processor.process(job, { finalAttempt: false })).rejects.toBeInstanceOf(
      RetryableEmbeddingError,
    );

    expect(await runOf(runId)).toMatchObject({ status: 'running', stage: 'embedding' });

    // It comes back: the next attempt finishes the work.
    provider.reset();
    expect(await processor.process(job, { finalAttempt: false })).toEqual({ state: 'done' });
    expect(await runOf(runId)).toMatchObject({ status: 'completed' });
  });

  it('fails the run on the last attempt, and leaves the index in place', async () => {
    const { repositoryId, runId, job } = await indexOnce();
    const total = (await chunksOf(repositoryId)).length;
    provider.fail('unavailable', { times: Infinity });

    expect(await processor.process(job, { finalAttempt: true })).toEqual({ state: 'done' });

    expect(await runOf(runId)).toMatchObject({
      status: 'failed',
      stage: null,
      errorCode: 'AI_UNAVAILABLE',
      waitingUntil: null,
    });
    expect(await repositoryOf(repositoryId)).toMatchObject({ status: 'ready', chunkCount: total });
    expect(await chunksOf(repositoryId)).toHaveLength(total);
    expect(await ctx.db.codeSymbol.count({ where: { repositoryId } })).toBeGreaterThan(0);
  });

  it.each(['denied', 'model_not_found'] as const)(
    'fails the run at once when nothing can work until the setup is fixed (%s)',
    async (kind) => {
      const { runId, job } = await indexOnce();
      provider.fail(kind, { times: Infinity });

      expect(await processor.process(job, { finalAttempt: false })).toEqual({ state: 'done' });

      expect(await runOf(runId)).toMatchObject({ status: 'failed', errorCode: 'AI_UNAVAILABLE' });
      expect(provider.embedCalls).toHaveLength(1);
    },
  );

  it('fails the run when this process has no AI key', async () => {
    const { runId, job } = await indexOnce();

    const outcome = await createEmbedChunksProcessor({ db: ctx.db, logger, ai: null }).process(
      job,
      {
        finalAttempt: false,
      },
    );

    expect(outcome).toEqual({ state: 'done' });
    expect(await runOf(runId)).toMatchObject({ status: 'failed', errorCode: 'AI_UNAVAILABLE' });
  });

  it('goes on with a later run after a failed one', async () => {
    const { repositoryId, job } = await indexOnce();
    provider.fail('denied', { times: Infinity });
    await processor.process(job, { finalAttempt: false });
    provider.reset();

    const again = await indexAgain(repositoryId, SNAPSHOT);
    await processor.process(again.job, { finalAttempt: false });

    expect(await runOf(again.runId)).toMatchObject({ status: 'completed' });
    expect((await chunksOf(repositoryId)).every((chunk) => chunk.embedded)).toBe(true);
  });
});

describe('when the service refuses a text', () => {
  it('gives up on that chunk only, and embeds the rest', async () => {
    const { repositoryId, runId, job } = await indexOnce();
    provider.refuseTexts((text) => text.includes('function multiply'));

    expect(await processor.process(job, { finalAttempt: false })).toEqual({ state: 'done' });

    const chunks = await chunksOf(repositoryId);
    const refused = chunks.filter((chunk) => chunk.embeddingError !== null);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ embedded: false, embeddingError: 'rejected' });
    expect(refused[0]?.content).toContain('function multiply');
    expect(chunks.filter((chunk) => chunk.embedded)).toHaveLength(chunks.length - 1);
    expect(await runOf(runId)).toMatchObject({ status: 'completed' });

    // It is not sent again by a later run, as long as its text stays the same.
    provider.reset();
    provider.refuseTexts((text) => text.includes('function multiply'));
    const again = await indexAgain(repositoryId, SNAPSHOT);
    expect(await runOf(again.runId)).toMatchObject({ status: 'completed', chunksTotal: 0 });
    expect(provider.embedCalls).toEqual([]);
  });

  it('sends texts one at a time when it is requests with several that are refused', async () => {
    const { repositoryId, runId, job } = await indexOnce();
    provider.refuseBatches(true);

    expect(await processor.process(job, { finalAttempt: false })).toEqual({ state: 'done' });

    const chunks = await chunksOf(repositoryId);
    expect(chunks.every((chunk) => chunk.embedded && chunk.embeddingError === null)).toBe(true);
    expect(provider.embedCalls.map((call) => call.texts.length)).toEqual([
      chunks.length,
      ...chunks.map(() => 1),
    ]);
    expect(await runOf(runId)).toMatchObject({ status: 'completed' });
  });

  it('fails the run instead of giving up on every chunk when nothing at all is accepted', async () => {
    const { repositoryId, runId, job } = await indexOnce();
    provider.refuseTexts(() => true);

    expect(await processor.process(job, { finalAttempt: false })).toEqual({ state: 'done' });

    expect(await runOf(runId)).toMatchObject({ status: 'failed', errorCode: 'AI_UNAVAILABLE' });
    expect((await chunksOf(repositoryId)).every((chunk) => chunk.embeddingError === null)).toBe(
      true,
    );
  });
});

describe('when the repository goes away', () => {
  it('abandons the job of a repository that was disconnected', async () => {
    const { repositoryId, job } = await indexOnce();
    const removed = await agent.delete(`${REPOSITORIES}/${repositoryId}`).set(CSRF_HEADERS);
    expect(removed.status).toBeLessThan(300);

    expect(await processor.process(job, { finalAttempt: false })).toEqual({ state: 'done' });

    expect(provider.embedCalls).toEqual([]);
  });

  it('stops between requests when the run was ended meanwhile', async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 40; index += 1) {
      files[`src/unit${String(index)}.ts`] =
        `export function unit${String(index)}(): number {\n  return ${String(index)};\n}\n`;
    }
    const { repositoryId, runId, job } = await indexOnce({ files });
    // The run is ended by something else while the first request is under way.
    const stopping: Ai = {
      ...ai,
      embed: async (texts, context) => {
        const vectors = await ai.embed(texts, context);
        await ctx.db.indexRun.update({
          where: { id: runId },
          data: { status: 'failed', stage: null, errorCode: 'INTERRUPTED' },
        });
        return vectors;
      },
    };

    const outcome = await createEmbedChunksProcessor({ db: ctx.db, logger, ai: stopping }).process(
      job,
      { finalAttempt: false },
    );

    expect(outcome).toEqual({ state: 'done' });
    expect(provider.embedCalls).toHaveLength(1);
    expect((await chunksOf(repositoryId)).filter((chunk) => chunk.embedded)).toHaveLength(32);
    expect(await runOf(runId)).toMatchObject({ status: 'failed', errorCode: 'INTERRUPTED' });
  });
});
