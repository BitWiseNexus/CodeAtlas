import { EnvValidationError, loadEnv, type Env } from './config/env.js';
import { createIndexQueue, createIndexWorker } from './jobs/queues.js';
import { tokenCipherFromEnv } from './lib/crypto.js';
import { createDb } from './lib/db.js';
import { createLogger } from './lib/logger.js';
import { createRedis } from './lib/redis.js';
import { createGithubModule } from './modules/github/index.js';
import { createIndexOrchestrator } from './modules/indexing/orchestrator.js';
import { recoverInterruptedRuns, sweepStaleSnapshots } from './modules/indexing/recovery.js';

/** Index runs handled at the same time by one worker process. */
const INDEXING_CONCURRENCY = 2;

function loadEnvOrExit(): Env {
  try {
    return loadEnv();
  } catch (error) {
    if (error instanceof EnvValidationError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
}

const env = loadEnvOrExit();
const logger = createLogger(env, 'worker');
const db = createDb(env.DATABASE_URL);
const redis = createRedis(env.REDIS_URL, logger);

const github = createGithubModule({
  env,
  db,
  redis,
  logger,
  cipher: tokenCipherFromEnv(env),
  fetch: globalThis.fetch,
});

const orchestrator = createIndexOrchestrator({
  db,
  logger,
  github,
  limits: {
    maxFileBytes: env.INDEX_MAX_FILE_BYTES,
    maxFiles: env.INDEX_MAX_FILES,
    maxArchiveBytes: env.INDEX_MAX_ARCHIVE_BYTES,
  },
  maxChunks: env.INDEX_MAX_CHUNKS,
});

const indexQueue = createIndexQueue({ redisUrl: env.REDIS_URL, logger });
const indexWorker = createIndexWorker({
  redisUrl: env.REDIS_URL,
  logger,
  concurrency: INDEXING_CONCURRENCY,
  handle: (job, attempt) => orchestrator.run(job.runId, attempt),
});

logger.info({ env: env.NODE_ENV, queues: ['indexing'] }, 'Worker started');

// Clean up after a previous worker that did not get to: runs the database still shows as
// active without a job behind them, and snapshot directories that were never removed.
void Promise.allSettled([
  recoverInterruptedRuns({ db, queue: indexQueue, logger }),
  sweepStaleSnapshots(logger),
]).then((results) => {
  for (const result of results) {
    if (result.status === 'rejected') {
      logger.warn({ err: result.reason as unknown }, 'startup recovery step failed');
    }
  }
});

let shuttingDown = false;

function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  logger.info({ signal }, 'Worker shutting down');

  // A run in progress gets a moment to finish; after that the process exits and the
  // queue hands the job to the next worker.
  setTimeout(() => process.exit(1), 30_000).unref();

  void (async () => {
    // The worker first, so a run in progress can still write its result.
    const results: PromiseSettledResult<unknown>[] = await Promise.allSettled([
      indexWorker.close(),
      indexQueue.close(),
    ]);
    results.push(...(await Promise.allSettled([db.$disconnect(), redis.quit()])));
    for (const result of results) {
      if (result.status === 'rejected') {
        logger.warn({ err: result.reason as unknown }, 'error while shutting down');
      }
    }
    process.exit(0);
  })();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
