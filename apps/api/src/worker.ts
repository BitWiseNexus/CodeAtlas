import { createAiFromEnv } from './ai/index.js';
import { EnvValidationError, loadEnv, type Env } from './config/env.js';
import { createAnalysisProcessor } from './jobs/processors/analysis.js';
import { createEmbedChunksProcessor } from './jobs/processors/embedChunks.js';
import { createMaintenanceProcessor } from './jobs/processors/maintenance.js';
import {
  createAnalysisQueue,
  createAnalysisWorker,
  createEmbeddingQueue,
  createEmbeddingWorker,
  createIndexQueue,
  createIndexWorker,
  createMaintenance,
  RECONCILE_JOB_NAME,
} from './jobs/queues.js';
import { tokenCipherFromEnv } from './lib/crypto.js';
import { createDb } from './lib/db.js';
import { createLogger } from './lib/logger.js';
import { createRedis } from './lib/redis.js';
import { recoverInterruptedAnalyses } from './modules/analysis/runs.js';
import { createGithubModule } from './modules/github/index.js';
import { createGraphService } from './modules/graph/service.js';
import { createIndexOrchestrator } from './modules/indexing/orchestrator.js';
import { recoverInterruptedRuns, sweepStaleSnapshots } from './modules/indexing/recovery.js';
import { createIndexingService } from './modules/indexing/service.js';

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

// Without a key nothing is embedded: runs end once the index is stored.
const ai = createAiFromEnv({ env, db, redis, logger });
const embeddingQueue = createEmbeddingQueue({ redisUrl: env.REDIS_URL, logger });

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
  ...(ai === null
    ? {}
    : {
        embedding: {
          model: ai.embedding.model,
          dimensions: ai.embedding.dimensions,
          enqueue: (job) => embeddingQueue.enqueue(job),
        },
      }),
});

const indexQueue = createIndexQueue({ redisUrl: env.REDIS_URL, logger });
const indexing = createIndexingService({ db, logger, queue: indexQueue, github });

/**
 * After a run ends: if a newer commit was seen meanwhile, its follow-up run starts now.
 * Never fails the job that just ended.
 */
async function followUp(repositoryId: string): Promise<void> {
  try {
    const run = await indexing.startPendingRun(repositoryId);
    if (run !== null) {
      logger.info({ runId: run.id, repositoryId }, 'follow-up index run started');
    }
  } catch (error) {
    logger.warn(
      { repositoryId, reason: error instanceof Error ? error.message : 'unknown' },
      'could not start the follow-up index run',
    );
  }
}

const indexWorker = createIndexWorker({
  redisUrl: env.REDIS_URL,
  logger,
  concurrency: INDEXING_CONCURRENCY,
  handle: async (job, attempt) => {
    try {
      await orchestrator.run(job.runId, attempt);
    } finally {
      // Does nothing while the run is still active (it waits for embedding or a retry).
      await followUp(job.repositoryId);
    }
  },
});

const embedder = createEmbedChunksProcessor({ db, logger, ai });
const embeddingWorker = createEmbeddingWorker({
  redisUrl: env.REDIS_URL,
  logger,
  handle: async (job, attempt) => {
    const outcome = await embedder.process(job, attempt);
    if (outcome.state === 'waiting') {
      return outcome.until;
    }
    await followUp(job.repositoryId);
    return null;
  },
});

// Analyses run one at a time; diagrams are drawn without AI when there is no key.
const analysisQueue = createAnalysisQueue({ redisUrl: env.REDIS_URL, logger });
const analysisProcessor = createAnalysisProcessor({
  db,
  logger,
  ai,
  graph: createGraphService({ db }),
});
const analysisWorker = createAnalysisWorker({
  redisUrl: env.REDIS_URL,
  logger,
  handle: (job) => analysisProcessor.process(job),
});

const maintenanceProcessor = createMaintenanceProcessor({ db, logger, github, indexing });
const maintenance = createMaintenance({
  redisUrl: env.REDIS_URL,
  logger,
  handle: async (jobName) => {
    if (jobName === RECONCILE_JOB_NAME) {
      await maintenanceProcessor.reconcile();
    } else {
      await maintenanceProcessor.purge();
    }
  },
});
void maintenance.schedule().catch((error: unknown) => {
  logger.warn(
    { reason: error instanceof Error ? error.message : 'unknown' },
    'could not schedule the maintenance jobs',
  );
});

logger.info(
  {
    env: env.NODE_ENV,
    queues: ['indexing', 'embedding', 'analysis', 'maintenance'],
    ai: ai !== null,
  },
  'Worker started',
);
if (ai === null) {
  logger.info('GEMINI_API_KEY is not set: chunks are not embedded and search is by words only');
} else {
  // Says so in the log if a configured model does not exist; never blocks the start.
  void ai.checkModels();
}

// Clean up after a previous worker that did not get to: runs the database still shows as
// active without a job behind them, and snapshot directories that were never removed.
void Promise.allSettled([
  recoverInterruptedRuns({ db, queue: indexQueue, embeddingQueue, logger }),
  recoverInterruptedAnalyses({ db, queue: analysisQueue, logger }),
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
      embeddingWorker.close(),
      analysisWorker.close(),
      maintenance.close(),
      indexQueue.close(),
      embeddingQueue.close(),
      analysisQueue.close(),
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
