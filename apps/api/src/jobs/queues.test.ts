import { Queue } from 'bullmq';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { resetRedis } from '../../test/context.js';
import { createRedis, waitForRedis, type Redis } from '../lib/redis.js';
import {
  createIndexQueue,
  createIndexWorker,
  INDEXING_QUEUE,
  indexJobSchema,
  queueConnection,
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
