import { createApp } from './app.js';
import { EnvValidationError, loadEnv, type Env } from './config/env.js';
import { createAnalysisQueue, createIndexQueue } from './jobs/queues.js';
import { createDb } from './lib/db.js';
import { createLogger } from './lib/logger.js';
import { createRedis } from './lib/redis.js';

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
const logger = createLogger(env, 'api');
const db = createDb(env.DATABASE_URL);
const redis = createRedis(env.REDIS_URL, logger);
const indexQueue = createIndexQueue({ redisUrl: env.REDIS_URL, logger });
const analysisQueue = createAnalysisQueue({ redisUrl: env.REDIS_URL, logger });
const app = createApp({ env, logger, db, redis, indexQueue, analysisQueue });

// Express 5 also calls the listen callback when binding fails, with the error as its argument.
const server = app.listen(env.PORT, (error) => {
  if (error) {
    logger.fatal({ err: error }, 'API failed to start');
    process.exit(1);
  }
  logger.info({ port: env.PORT, env: env.NODE_ENV }, 'API listening');
});

let shuttingDown = false;

function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  logger.info({ signal }, 'API shutting down');

  // Do not hang forever on open keep-alive connections or a stuck dependency.
  setTimeout(() => process.exit(1), 10_000).unref();

  server.close(() => {
    void closeConnections().finally(() => process.exit(0));
  });
}

async function closeConnections(): Promise<void> {
  const results = await Promise.allSettled([
    indexQueue.close(),
    analysisQueue.close(),
    db.$disconnect(),
    redis.quit(),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') {
      logger.warn({ err: result.reason as unknown }, 'error while closing a connection');
    }
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
