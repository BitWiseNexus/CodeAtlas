import { Queue, Worker, type ConnectionOptions, type Job } from 'bullmq';
import { z } from 'zod';
import type { Logger } from '../lib/logger.js';

export const INDEXING_QUEUE = 'indexing';
const INDEX_JOB_NAME = 'index-repository';
/** Attempts per run, with growing pauses in between, for failures that may pass. */
const INDEX_JOB_ATTEMPTS = 3;
const INDEX_JOB_BACKOFF_MS = 5_000;
/** How long handing a job to Redis may take before the request gives up. */
const ENQUEUE_TIMEOUT_MS = 5_000;

/**
 * What an index job carries: IDs and nothing else. The worker reads everything it needs
 * from the database, so no token, path or source code ever sits in Redis.
 */
export const indexJobSchema = z.strictObject({
  runId: z.uuid(),
  repositoryId: z.uuid(),
});
export type IndexJob = z.infer<typeof indexJobSchema>;

/**
 * Connection settings for the queue library, which opens its own connections (a worker
 * needs a blocking one, which the request-path client is not suited for).
 */
export function queueConnection(redisUrl: string): ConnectionOptions {
  const url = new URL(redisUrl);
  return {
    host: url.hostname,
    port: url.port === '' ? 6379 : Number(url.port),
    db: url.pathname.length > 1 ? Number(url.pathname.slice(1)) : 0,
    ...(url.username === '' ? {} : { username: decodeURIComponent(url.username) }),
    ...(url.password === '' ? {} : { password: decodeURIComponent(url.password) }),
    ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
  };
}

/** The API's side of the indexing queue. */
export interface IndexQueue {
  /** Hands a run to the worker. Rejects if Redis does not take it in time. */
  enqueue(job: IndexJob): Promise<void>;
  /** Whether a job for this run is still waiting or being worked on. */
  isPending(runId: string): Promise<boolean>;
  close(): Promise<void>;
}

export interface IndexQueueOptions {
  redisUrl: string;
  logger: Logger;
  /** Pause before the first retry; it doubles with each further one. Tests shorten it. */
  backoffMs?: number;
}

export function createIndexQueue(options: IndexQueueOptions): IndexQueue {
  const { redisUrl, logger } = options;
  const queue = new Queue<IndexJob>(INDEXING_QUEUE, {
    connection: queueConnection(redisUrl),
    defaultJobOptions: {
      attempts: INDEX_JOB_ATTEMPTS,
      backoff: { type: 'exponential', delay: options.backoffMs ?? INDEX_JOB_BACKOFF_MS },
      // Run history lives in PostgreSQL; Redis only needs the job until it is done.
      removeOnComplete: { age: 60 * 60, count: 200 },
      removeOnFail: { age: 24 * 60 * 60, count: 200 },
    },
  });
  queue.on('error', (error) => {
    logger.warn({ reason: error.message }, 'indexing queue connection error');
  });

  return {
    async enqueue(job) {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('The indexing queue did not accept the job in time'));
        }, ENQUEUE_TIMEOUT_MS);
      });
      try {
        // The run ID is the job ID: adding the same run twice is a no-op.
        await Promise.race([queue.add(INDEX_JOB_NAME, job, { jobId: job.runId }), timeout]);
      } finally {
        clearTimeout(timer);
      }
    },

    async isPending(runId) {
      const job = await queue.getJob(runId);
      if (job === undefined) {
        return false;
      }
      const state = await job.getState();
      return state !== 'completed' && state !== 'failed' && state !== 'unknown';
    },

    close: () => queue.close(),
  };
}

export interface IndexWorkerOptions {
  redisUrl: string;
  logger: Logger;
  /** Runs handled at the same time by this process. */
  concurrency: number;
  /**
   * Performs the run. Throwing asks the queue to try again later (until the attempts are
   * used up); returning ends the job.
   */
  handle(job: IndexJob, attempt: { finalAttempt: boolean }): Promise<void>;
}

export interface IndexWorker {
  /** Stops taking jobs and waits for the ones in progress. */
  close(): Promise<void>;
}

export function createIndexWorker(options: IndexWorkerOptions): IndexWorker {
  const { logger } = options;

  const worker = new Worker<IndexJob>(
    INDEXING_QUEUE,
    async (job: Job<IndexJob>) => {
      const parsed = indexJobSchema.safeParse(job.data);
      if (!parsed.success) {
        // Not something this code enqueued. Retrying cannot fix it.
        logger.error({ jobId: job.id }, 'discarding an index job with an invalid payload');
        return;
      }
      const attempts = job.opts.attempts ?? 1;
      await options.handle(parsed.data, { finalAttempt: job.attemptsMade + 1 >= attempts });
    },
    { connection: queueConnection(options.redisUrl), concurrency: options.concurrency },
  );

  worker.on('error', (error) => {
    logger.warn({ reason: error.message }, 'indexing worker connection error');
  });
  worker.on('failed', (job, error) => {
    logger.warn({ jobId: job?.id, reason: error.message }, 'index job attempt failed');
  });

  return { close: () => worker.close() };
}
