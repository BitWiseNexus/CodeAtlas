import express, { type Express, type RequestHandler } from 'express';
import type { Logger } from './lib/logger.js';
import { requestId } from './middleware/requestId.js';
import { healthRouter } from './modules/health/routes.js';

export interface AppDependencies {
  logger: Logger;
}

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
 */
export function createApp({ logger }: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use(requestId);
  app.use(requestLogger(logger));

  const api = express.Router();
  api.use('/health', healthRouter);

  app.use('/api/v1', api);

  return app;
}
