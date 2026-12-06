import express, { type Express, type RequestHandler } from 'express';
import type { Env } from './config/env.js';
import type { Db } from './lib/db.js';
import type { Logger } from './lib/logger.js';
import type { Redis } from './lib/redis.js';
import { errorHandler, notFoundHandler } from './middleware/error.js';
import { rateLimit } from './middleware/rateLimit.js';
import { requestId } from './middleware/requestId.js';
import { securityMiddleware } from './middleware/security.js';
import { createHealthRouter } from './modules/health/routes.js';

export interface AppDependencies {
  env: Env;
  logger: Logger;
  db: Db;
  redis: Redis;
}

/** Baseline limit for every API route except the health probes. */
const GLOBAL_RATE_LIMIT = { name: 'global', limit: 300, windowMs: 60_000 } as const;

/** Largest JSON request body the API accepts. */
const JSON_BODY_LIMIT = '100kb';

/** Logs one line per completed request. Bodies and headers are never logged. */
function requestLogger(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const startedAt = performance.now();
    // Captured now: routers rewrite `req.url` while handling, and the query string
    // is deliberately left out because it can carry sensitive values.
    const path = req.path;
    res.on('finish', () => {
      logger.info(
        {
          requestId: res.locals.requestId,
          method: req.method,
          path,
          status: res.statusCode,
          durationMs: Math.round(performance.now() - startedAt),
        },
        'request completed',
      );
    });
    next();
  };
}

/**
 * Builds the Express application without starting a server, so tests can drive it
 * directly with Supertest.
 *
 * Express 5 forwards errors thrown by async handlers to the error middleware itself,
 * so routes need no wrapper.
 */
export function createApp({ env, logger, db, redis }: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use(requestId);
  app.use(requestLogger(logger));
  app.use(securityMiddleware(env));

  const api = express.Router();

  // Health probes come before the rate limiter and body parser: they must keep answering
  // when Redis is down and are called frequently by monitoring.
  api.use('/health', createHealthRouter({ db, redis }));

  api.use(rateLimit({ redis, logger, ...GLOBAL_RATE_LIMIT }));
  api.use(express.json({ limit: JSON_BODY_LIMIT }));

  // Feature routers are mounted here from Phase 3 onwards.

  app.use('/api/v1', api);

  app.use(notFoundHandler);
  app.use(errorHandler(logger));

  return app;
}
