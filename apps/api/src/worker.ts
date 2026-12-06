import { EnvValidationError, loadEnv, type Env } from './config/env.js';
import { createLogger } from './lib/logger.js';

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

// Placeholder: queues and processors are registered here from Phase 5 onwards.
// Until then the timer only keeps the process alive so it behaves like the real worker.
const keepAlive = setInterval(() => undefined, 60_000);

logger.info({ env: env.NODE_ENV }, 'Worker started (no queues registered yet)');

function shutdown(signal: NodeJS.Signals): void {
  logger.info({ signal }, 'Worker shutting down');
  clearInterval(keepAlive);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
