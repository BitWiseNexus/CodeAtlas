import { DelayedError, Queue, Worker, type ConnectionOptions, type Job } from 'bullmq';
import { z } from 'zod';
import type { Logger } from '../lib/logger.js';

export const INDEXING_QUEUE = 'indexing';
export const EMBEDDING_QUEUE = 'embedding';
const INDEX_JOB_NAME = 'index-repository';
/** Attempts per run, with growing pauses in between, for failures that may pass. */
const INDEX_JOB_ATTEMPTS = 3;
const INDEX_JOB_BACKOFF_MS = 5_000;
const EMBED_JOB_NAME = 'embed-chunks';
/** Attempts while the AI service is unreachable. Waiting for quota does not use one up. */
const EMBED_JOB_ATTEMPTS = 4;
const EMBED_JOB_BACKOFF_MS = 30_000;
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

/**
 * The queue of runs whose chunks are to be embedded. A job carries the same two IDs as
 * an index job; which chunks are missing is read from the database every time, so the
 * backlog survives the loss of Redis.
 */
export type EmbeddingQueue = IndexQueue;

export function createEmbeddingQueue(options: IndexQueueOptions): EmbeddingQueue {
  const { redisUrl, logger } = options;
  const queue = new Queue<IndexJob>(EMBEDDING_QUEUE, {
    connection: queueConnection(redisUrl),
    defaultJobOptions: {
      attempts: EMBED_JOB_ATTEMPTS,
      backoff: { type: 'exponential', delay: options.backoffMs ?? EMBED_JOB_BACKOFF_MS },
      // Removed at once, so the same run can be handed over again after a failure.
      removeOnComplete: true,
      removeOnFail: true,
    },
  });
  queue.on('error', (error) => {
    logger.warn({ reason: error.message }, 'embedding queue connection error');
  });

  return {
    async enqueue(job) {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('The embedding queue did not accept the job in time'));
        }, ENQUEUE_TIMEOUT_MS);
      });
      try {
        // One job per run: handing a run over twice while its job exists is a no-op.
        await Promise.race([queue.add(EMBED_JOB_NAME, job, { jobId: job.runId }), timeout]);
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

export const MAINTENANCE_QUEUE = 'maintenance';
/** Compares every indexed repository with its branch on GitHub and syncs the ones behind. */
export const RECONCILE_JOB_NAME = 'reconcile-repositories';
/** How often the reconciliation runs: one GitHub request per indexed repository each time. */
export const RECONCILE_INTERVAL_MS = 60 * 60 * 1000;
/** Deletes what is past its retention period, including the data of revoked repositories. */
export const PURGE_JOB_NAME = 'purge-expired';
export const PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type MaintenanceJobName = typeof RECONCILE_JOB_NAME | typeof PURGE_JOB_NAME;
const MAINTENANCE_SCHEDULES: readonly { name: MaintenanceJobName; every: number }[] = [
  { name: RECONCILE_JOB_NAME, every: RECONCILE_INTERVAL_MS },
  { name: PURGE_JOB_NAME, every: PURGE_INTERVAL_MS },
];

function isMaintenanceJobName(name: string): name is MaintenanceJobName {
  return MAINTENANCE_SCHEDULES.some((schedule) => schedule.name === name);
}

/** Maintenance jobs carry nothing: they read what to do from the database. */
const maintenanceJobSchema = z.strictObject({});

export interface MaintenanceOptions {
  redisUrl: string;
  logger: Logger;
  /** Performs the job with this name. Throwing only logs: the next scheduled run tries again. */
  handle(jobName: MaintenanceJobName): Promise<void>;
}

export interface Maintenance {
  /** Registers the schedules; doing it again (every worker start) changes nothing. */
  schedule(): Promise<void>;
  close(): Promise<void>;
}

/**
 * The queue of jobs no request starts. Job schedulers in Redis add a reconciliation every
 * hour and a purge every day, however many workers register them; one job is worked on at
 * a time.
 */
export function createMaintenance(options: MaintenanceOptions): Maintenance {
  const { redisUrl, logger } = options;
  const connection = queueConnection(redisUrl);
  const queue = new Queue(MAINTENANCE_QUEUE, {
    connection,
    defaultJobOptions: { removeOnComplete: true, removeOnFail: { count: 50 } },
  });
  queue.on('error', (error) => {
    logger.warn({ reason: error.message }, 'maintenance queue connection error');
  });

  const worker = new Worker(
    MAINTENANCE_QUEUE,
    async (job: Job) => {
      const name = job.name;
      if (!isMaintenanceJobName(name) || !maintenanceJobSchema.safeParse(job.data).success) {
        logger.error({ jobId: job.id }, 'discarding an unknown maintenance job');
        return;
      }
      await options.handle(name);
    },
    { connection, concurrency: 1 },
  );
  worker.on('error', (error) => {
    logger.warn({ reason: error.message }, 'maintenance worker connection error');
  });
  worker.on('failed', (job, error) => {
    logger.warn({ jobId: job?.id, reason: error.message }, 'maintenance job failed');
  });

  return {
    async schedule() {
      for (const { name, every } of MAINTENANCE_SCHEDULES) {
        // Registering one again would run it at once, and a worker restarted on every save
        // in development would then ask GitHub about every repository each time.
        const existing = await queue.getJobScheduler(name);
        if (existing?.every === every) {
          continue;
        }
        await queue.upsertJobScheduler(name, { every }, { name, data: {} });
      }
    },
    async close() {
      await worker.close();
      await queue.close();
    },
  };
}

export interface EmbeddingWorkerOptions {
  redisUrl: string;
  logger: Logger;
  /**
   * Embeds what is missing for the run. Returning a time asks for the job to be run again
   * then (the quota is used up until then); throwing asks for another attempt after a
   * pause; returning `null` ends the job.
   */
  handle(job: IndexJob, attempt: { finalAttempt: boolean }): Promise<Date | null>;
}

/**
 * Works through the embedding queue one run at a time: all runs share one quota, so
 * working on two at once would only make each slower.
 */
export function createEmbeddingWorker(options: EmbeddingWorkerOptions): IndexWorker {
  const { logger } = options;

  const worker = new Worker<IndexJob>(
    EMBEDDING_QUEUE,
    async (job: Job<IndexJob>, token?: string) => {
      const parsed = indexJobSchema.safeParse(job.data);
      if (!parsed.success) {
        logger.error({ jobId: job.id }, 'discarding an embedding job with an invalid payload');
        return;
      }
      const attempts = job.opts.attempts ?? 1;
      const resumeAt = await options.handle(parsed.data, {
        finalAttempt: job.attemptsMade + 1 >= attempts,
      });
      if (resumeAt !== null) {
        // Back into the queue until the quota allows more. Not a failure and not an attempt.
        await job.moveToDelayed(Math.max(resumeAt.getTime(), Date.now() + 1_000), token);
        throw new DelayedError();
      }
    },
    { connection: queueConnection(options.redisUrl), concurrency: 1 },
  );

  worker.on('error', (error) => {
    logger.warn({ reason: error.message }, 'embedding worker connection error');
  });
  worker.on('failed', (job, error) => {
    logger.warn({ jobId: job?.id, reason: error.message }, 'embedding job attempt failed');
  });

  return { close: () => worker.close() };
}

export const ANALYSIS_QUEUE = 'analysis';
/** Draws the architecture diagram of a repository or of one of its directories. */
export const ARCHITECTURE_JOB_NAME = 'generate-architecture';

/**
 * The queue of analysis runs. A job carries the run's and the repository's IDs; what to
 * analyse is read from the run. One attempt: a run that fails says so on its row and is
 * started again by the user, never behind their back, because a run may spend AI quota.
 */
export type AnalysisQueue = IndexQueue;

export function createAnalysisQueue(options: Omit<IndexQueueOptions, 'backoffMs'>): AnalysisQueue {
  const { redisUrl, logger } = options;
  const queue = new Queue<IndexJob>(ANALYSIS_QUEUE, {
    connection: queueConnection(redisUrl),
    defaultJobOptions: { attempts: 1, removeOnComplete: true, removeOnFail: true },
  });
  queue.on('error', (error) => {
    logger.warn({ reason: error.message }, 'analysis queue connection error');
  });

  return {
    async enqueue(job) {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('The analysis queue did not accept the job in time'));
        }, ENQUEUE_TIMEOUT_MS);
      });
      try {
        await Promise.race([queue.add(ARCHITECTURE_JOB_NAME, job, { jobId: job.runId }), timeout]);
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

export interface AnalysisWorkerOptions {
  redisUrl: string;
  logger: Logger;
  /** Carries out the run. It ends the run itself, failed or not; throwing only logs. */
  handle(job: IndexJob): Promise<void>;
}

/** Works through the analysis queue one run at a time: every run shares the AI quota. */
export function createAnalysisWorker(options: AnalysisWorkerOptions): IndexWorker {
  const { logger } = options;

  const worker = new Worker<IndexJob>(
    ANALYSIS_QUEUE,
    async (job: Job<IndexJob>) => {
      const parsed = indexJobSchema.safeParse(job.data);
      if (job.name !== ARCHITECTURE_JOB_NAME || !parsed.success) {
        // Not something this code enqueued. Retrying cannot fix it.
        logger.error({ jobId: job.id }, 'discarding an unknown analysis job');
        return;
      }
      await options.handle(parsed.data);
    },
    { connection: queueConnection(options.redisUrl), concurrency: 1 },
  );

  worker.on('error', (error) => {
    logger.warn({ reason: error.message }, 'analysis worker connection error');
  });
  worker.on('failed', (job, error) => {
    logger.warn({ jobId: job?.id, reason: error.message }, 'analysis job failed');
  });

  return { close: () => worker.close() };
}
