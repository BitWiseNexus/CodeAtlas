import { Queue } from 'bullmq';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { resetRedis } from '../../test/context.js';
import { createRedis, waitForRedis, type Redis } from '../lib/redis.js';
import {
  ANALYSIS_QUEUE,
  createAnalysisQueue,
  createAnalysisWorker,
  createEmbeddingQueue,
  createEmbeddingWorker,
  createIndexQueue,
  createIndexWorker,
  createMaintenance,
  EMBEDDING_QUEUE,
  INDEXING_QUEUE,
  indexJobSchema,
  MAINTENANCE_QUEUE,
  PURGE_INTERVAL_MS,
  PURGE_JOB_NAME,
  queueConnection,
  RECONCILE_INTERVAL_MS,
  RECONCILE_JOB_NAME,
  type IndexJob,
  type IndexQueue,
  type IndexWorker,
} from './queues.js';

const logger = pino({ level: 'silent' });
const redisUrl = inject('redisUrl');

const JOB: IndexJob = {
  runId: '0193a5c2-7b1e-7c3a-9f00-0000000000a1',
  repositoryId: '0193a5c2-7b1e-7c3a-9f00-0000000000b1',
};
const OTHER_JOB: IndexJob = {
  runId: '0193a5c2-7b1e-7c3a-9f00-0000000000a2',
  repositoryId: '0193a5c2-7b1e-7c3a-9f00-0000000000b2',
};

let redis: Redis;
let queue: IndexQueue;
let worker: IndexWorker | null = null;

beforeAll(async () => {
  redis = createRedis(redisUrl, logger);
  await waitForRedis(redis);
});

beforeEach(async () => {
  await resetRedis(redis);
  queue = createIndexQueue({ redisUrl, logger, backoffMs: 20 });
});

afterEach(async () => {
  await worker?.close();
  worker = null;
  await queue.close();
});

afterAll(async () => {
  await redis.quit();
});

/** Resolves once `condition` holds; fails the test if it does not within the time given. */
async function eventually(condition: () => boolean | Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error('Condition was not met in time');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function startWorker(handle: (job: IndexJob, attempt: { finalAttempt: boolean }) => Promise<void>) {
  worker = createIndexWorker({ redisUrl, logger, concurrency: 2, handle });
}

describe('queueConnection', () => {
  it('reads host, port and database from the URL', () => {
    expect(queueConnection('redis://127.0.0.1:6380/1')).toEqual({
      host: '127.0.0.1',
      port: 6380,
      db: 1,
    });
  });

  it('defaults to port 6379 and database 0', () => {
    expect(queueConnection('redis://cache.internal')).toEqual({
      host: 'cache.internal',
      port: 6379,
      db: 0,
    });
  });

  it('reads credentials and TLS', () => {
    expect(queueConnection('rediss://default:p%40ss%2Fword@example.upstash.io:6379')).toEqual({
      host: 'example.upstash.io',
      port: 6379,
      db: 0,
      username: 'default',
      password: 'p@ss/word',
      tls: {},
    });
  });
});

describe('indexJobSchema', () => {
  it('accepts IDs and nothing else', () => {
    expect(indexJobSchema.safeParse(JOB).success).toBe(true);
    expect(indexJobSchema.safeParse({ ...JOB, token: 'ghs_x' }).success).toBe(false);
    expect(indexJobSchema.safeParse({ runId: JOB.runId }).success).toBe(false);
    expect(indexJobSchema.safeParse({ ...JOB, runId: 'run-1' }).success).toBe(false);
  });
});

describe('the indexing queue and its worker', () => {
  it('hands an enqueued run to the worker, as a first attempt', async () => {
    const handled: [IndexJob, { finalAttempt: boolean }][] = [];
    startWorker((job, attempt) => {
      handled.push([job, attempt]);
      return Promise.resolve();
    });

    await queue.enqueue(JOB);

    await eventually(() => handled.length === 1);
    expect(handled).toEqual([[JOB, { finalAttempt: false }]]);
  });

  it('stores nothing but the two IDs in Redis for a job', async () => {
    await queue.enqueue(JOB);

    const raw = new Queue(INDEXING_QUEUE, { connection: queueConnection(redisUrl) });
    try {
      const job = await raw.getJob(JOB.runId);
      expect(job?.data).toEqual(JOB);
      expect(job?.id).toBe(JOB.runId);
      expect(job?.opts.attempts).toBe(3);
    } finally {
      await raw.close();
    }
  });

  it('knows whether a run still has a job', async () => {
    expect(await queue.isPending(JOB.runId)).toBe(false);

    await queue.enqueue(JOB);
    expect(await queue.isPending(JOB.runId)).toBe(true);
    expect(await queue.isPending(OTHER_JOB.runId)).toBe(false);

    let handled = 0;
    startWorker(() => {
      handled += 1;
      return Promise.resolve();
    });
    await eventually(() => handled === 1);
    await eventually(async () => !(await queue.isPending(JOB.runId)));
  });

  it('runs a run once even if it is enqueued twice', async () => {
    await queue.enqueue(JOB);
    await queue.enqueue(JOB);
    await queue.enqueue(OTHER_JOB);

    const handled: string[] = [];
    startWorker((job) => {
      handled.push(job.runId);
      return Promise.resolve();
    });

    await eventually(() => handled.length >= 2);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(handled.sort()).toEqual([JOB.runId, OTHER_JOB.runId]);
  });

  it('tries a failing run three times and says which attempt is the last', async () => {
    const attempts: boolean[] = [];
    startWorker((_job, attempt) => {
      attempts.push(attempt.finalAttempt);
      return Promise.reject(new Error('GitHub is down'));
    });

    await queue.enqueue(JOB);

    await eventually(() => attempts.length === 3);
    await eventually(async () => !(await queue.isPending(JOB.runId)));
    // No fourth attempt.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(attempts).toEqual([false, false, true]);
  });

  it('stops retrying once an attempt succeeds', async () => {
    const attempts: boolean[] = [];
    startWorker((_job, attempt) => {
      attempts.push(attempt.finalAttempt);
      return attempts.length === 1 ? Promise.reject(new Error('once')) : Promise.resolve();
    });

    await queue.enqueue(JOB);

    await eventually(async () => attempts.length === 2 && !(await queue.isPending(JOB.runId)));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(attempts).toEqual([false, false]);
  });

  it('discards a job whose payload is not what CodeAtlas enqueues', async () => {
    const handled: IndexJob[] = [];
    startWorker((job) => {
      handled.push(job);
      return Promise.resolve();
    });
    const raw = new Queue(INDEXING_QUEUE, { connection: queueConnection(redisUrl) });
    try {
      await raw.add('index-repository', { runId: 'not-a-uuid', token: 'ghs_x' }, { jobId: 'bad' });
      await queue.enqueue(JOB);

      await eventually(() => handled.length === 1);
      expect(handled).toEqual([JOB]);
      // Finished, not left to be retried.
      await eventually(async () => (await (await raw.getJob('bad'))?.getState()) === 'completed');
    } finally {
      await raw.close();
    }
  });

  it('waits for a run in progress when the worker is closed', async () => {
    let finished = false;
    let started = false;
    startWorker(async () => {
      started = true;
      await new Promise((resolve) => setTimeout(resolve, 300));
      finished = true;
    });
    await queue.enqueue(JOB);
    await eventually(() => started);

    await worker?.close();
    worker = null;

    expect(finished).toBe(true);
  });
});

describe('the embedding queue and its worker', () => {
  let embeddingQueue: IndexQueue;
  let embeddingWorker: IndexWorker | null = null;

  beforeEach(() => {
    embeddingQueue = createEmbeddingQueue({ redisUrl, logger, backoffMs: 20 });
  });

  afterEach(async () => {
    await embeddingWorker?.close();
    embeddingWorker = null;
    await embeddingQueue.close();
  });

  function startEmbeddingWorker(
    handle: (job: IndexJob, attempt: { finalAttempt: boolean }) => Promise<Date | null>,
  ) {
    embeddingWorker = createEmbeddingWorker({ redisUrl, logger, handle });
  }

  it('hands a run to the worker with nothing but its two IDs', async () => {
    await embeddingQueue.enqueue(JOB);
    const raw = new Queue(EMBEDDING_QUEUE, { connection: queueConnection(redisUrl) });
    try {
      const job = await raw.getJob(JOB.runId);
      expect(job?.data).toEqual(JOB);
      expect(job?.name).toBe('embed-chunks');
      expect(job?.opts.attempts).toBe(4);
    } finally {
      await raw.close();
    }
    // Its own queue: the indexing worker never sees it.
    expect(await queue.isPending(JOB.runId)).toBe(false);

    const handled: [IndexJob, { finalAttempt: boolean }][] = [];
    startEmbeddingWorker((job, attempt) => {
      handled.push([job, attempt]);
      return Promise.resolve(null);
    });

    await eventually(() => handled.length === 1);
    expect(handled).toEqual([[JOB, { finalAttempt: false }]]);
    await eventually(async () => !(await embeddingQueue.isPending(JOB.runId)));
  });

  it('runs the job again at the time the handler names, without using up an attempt', async () => {
    const calls: { at: number; finalAttempt: boolean }[] = [];
    let resumeAt = 0;
    startEmbeddingWorker((_job, attempt) => {
      calls.push({ at: Date.now(), finalAttempt: attempt.finalAttempt });
      if (calls.length <= 4) {
        // More waits than the job has attempts.
        resumeAt = Date.now() + 150;
        return Promise.resolve(new Date(resumeAt));
      }
      return Promise.resolve(null);
    });

    await embeddingQueue.enqueue(JOB);

    await eventually(() => calls.length === 1);
    // Waiting, not gone: recovery must see that the run still has a job.
    expect(await embeddingQueue.isPending(JOB.runId)).toBe(true);
    await eventually(() => calls.length === 5, 15_000);
    await eventually(async () => !(await embeddingQueue.isPending(JOB.runId)));
    expect(calls.map((call) => call.finalAttempt)).toEqual([false, false, false, false, false]);
    // Never sooner than a second later, however soon the handler asked for.
    expect((calls[1]?.at ?? 0) - (calls[0]?.at ?? 0)).toBeGreaterThanOrEqual(950);
  }, 20_000);

  it('tries a failing job four times and says which attempt is the last', async () => {
    const attempts: boolean[] = [];
    startEmbeddingWorker((_job, attempt) => {
      attempts.push(attempt.finalAttempt);
      return Promise.reject(new Error('the AI service is down'));
    });

    await embeddingQueue.enqueue(JOB);

    await eventually(() => attempts.length === 4);
    await eventually(async () => !(await embeddingQueue.isPending(JOB.runId)));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(attempts).toEqual([false, false, false, true]);
  });

  it('takes the same run again once its job has ended, whichever way', async () => {
    const outcomes: ('ok' | 'fail')[] = ['ok', 'fail', 'fail', 'fail', 'fail', 'ok'];
    let handled = 0;
    startEmbeddingWorker(() => {
      const outcome = outcomes[handled];
      handled += 1;
      return outcome === 'fail' ? Promise.reject(new Error('down')) : Promise.resolve(null);
    });

    await embeddingQueue.enqueue(JOB);
    await eventually(async () => handled === 1 && !(await embeddingQueue.isPending(JOB.runId)));

    // A job that fails for good is forgotten as well.
    await embeddingQueue.enqueue(JOB);
    await eventually(async () => handled === 5 && !(await embeddingQueue.isPending(JOB.runId)));

    await embeddingQueue.enqueue(JOB);
    await eventually(async () => handled === 6 && !(await embeddingQueue.isPending(JOB.runId)));
  });

  it('works on one run at a time', async () => {
    let running = 0;
    let most = 0;
    let finished = 0;
    startEmbeddingWorker(async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 100));
      running -= 1;
      finished += 1;
      return null;
    });

    await embeddingQueue.enqueue(JOB);
    await embeddingQueue.enqueue(OTHER_JOB);

    await eventually(() => finished === 2);
    expect(most).toBe(1);
  });

  it('discards a job whose payload is not what CodeAtlas enqueues', async () => {
    const handled: IndexJob[] = [];
    startEmbeddingWorker((job) => {
      handled.push(job);
      return Promise.resolve(null);
    });
    const raw = new Queue(EMBEDDING_QUEUE, { connection: queueConnection(redisUrl) });
    try {
      await raw.add(
        'embed-chunks',
        { runId: JOB.runId, content: 'const a = 1;' },
        { jobId: 'bad' },
      );
      await embeddingQueue.enqueue(JOB);

      await eventually(() => handled.length === 1);
      expect(handled).toEqual([JOB]);
    } finally {
      await raw.close();
    }
  });
});

describe('the analysis queue and its worker', () => {
  let analysisQueue: IndexQueue;
  let analysisWorker: IndexWorker | null = null;

  beforeEach(() => {
    analysisQueue = createAnalysisQueue({ redisUrl, logger });
  });

  afterEach(async () => {
    await analysisWorker?.close();
    analysisWorker = null;
    await analysisQueue.close();
  });

  it('hands a run to the worker once, with nothing but its two IDs, and never retries it', async () => {
    await analysisQueue.enqueue(JOB);
    await analysisQueue.enqueue(JOB);
    const raw = new Queue(ANALYSIS_QUEUE, { connection: queueConnection(redisUrl) });
    try {
      const job = await raw.getJob(JOB.runId);
      expect(job?.data).toEqual(JOB);
      expect(job?.name).toBe('generate-architecture');
      expect(job?.opts.attempts).toBe(1);
    } finally {
      await raw.close();
    }

    const handled: IndexJob[] = [];
    analysisWorker = createAnalysisWorker({
      redisUrl,
      logger,
      handle: (job) => {
        handled.push(job);
        return Promise.reject(new Error('fails once'));
      },
    });
    await eventually(async () => !(await analysisQueue.isPending(JOB.runId)));
    expect(handled).toEqual([JOB]);
  });

  it('discards a job of another name or with another payload', async () => {
    const handled: IndexJob[] = [];
    analysisWorker = createAnalysisWorker({
      redisUrl,
      logger,
      handle: (job) => {
        handled.push(job);
        return Promise.resolve();
      },
    });
    const raw = new Queue(ANALYSIS_QUEUE, { connection: queueConnection(redisUrl) });
    try {
      await raw.add('scan-findings', JOB, { jobId: 'other-name' });
      await raw.add('generate-architecture', { ...JOB, prompt: 'x' }, { jobId: 'bad' });
      await analysisQueue.enqueue(OTHER_JOB);

      await eventually(() => handled.length === 1);
      expect(handled).toEqual([OTHER_JOB]);
    } finally {
      await raw.close();
    }
  });
});

describe('the maintenance queue', () => {
  it('runs the reconciliation and the purge at once when scheduled, and registers each schedule only once', async () => {
    const handled: string[] = [];
    const maintenance = createMaintenance({
      redisUrl,
      logger,
      handle: (name) => {
        handled.push(name);
        return Promise.resolve();
      },
    });
    const raw = new Queue(MAINTENANCE_QUEUE, { connection: queueConnection(redisUrl) });
    try {
      await maintenance.schedule();
      await eventually(() => handled.length === 2);
      // A restarted worker schedules again: no further jobs, the same schedules.
      await maintenance.schedule();
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect([...handled].sort()).toEqual([PURGE_JOB_NAME, RECONCILE_JOB_NAME]);
      const schedulers = await raw.getJobSchedulers();
      expect(
        schedulers
          .map((scheduler) => [scheduler.key, scheduler.every])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      ).toEqual([
        [PURGE_JOB_NAME, PURGE_INTERVAL_MS],
        [RECONCILE_JOB_NAME, RECONCILE_INTERVAL_MS],
      ]);
    } finally {
      await maintenance.close();
      await raw.close();
    }
  });

  it('discards a job it does not know, or one that carries data', async () => {
    const handled: string[] = [];
    const maintenance = createMaintenance({
      redisUrl,
      logger,
      handle: (name) => {
        handled.push(name);
        return Promise.resolve();
      },
    });
    const raw = new Queue(MAINTENANCE_QUEUE, { connection: queueConnection(redisUrl) });
    try {
      await raw.add('purge-everything', {});
      await raw.add(RECONCILE_JOB_NAME, { repositoryId: JOB.repositoryId });
      await raw.add(PURGE_JOB_NAME, { repositoryId: JOB.repositoryId });
      await raw.add(RECONCILE_JOB_NAME, {});
      await raw.add(PURGE_JOB_NAME, {});

      await eventually(() => handled.length === 2);
      await eventually(async () => (await raw.getJobCounts('wait', 'active')).wait === 0);
      expect(handled).toEqual([RECONCILE_JOB_NAME, PURGE_JOB_NAME]);
    } finally {
      await maintenance.close();
      await raw.close();
    }
  });
});

describe('when Redis cannot be reached', () => {
  it('gives up enqueueing after a few seconds instead of hanging the request', async () => {
    // Nothing listens on this port.
    const unreachable = createIndexQueue({ redisUrl: 'redis://127.0.0.1:6399/1', logger });
    const startedAt = Date.now();
    try {
      await expect(unreachable.enqueue(JOB)).rejects.toThrow(/did not accept the job in time/);
      expect(Date.now() - startedAt).toBeLessThan(8000);
    } finally {
      // Closing a queue that never connected must not hang either.
      await Promise.race([
        unreachable.close().catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
    }
  }, 15_000);
});
