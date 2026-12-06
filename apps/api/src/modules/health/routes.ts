import type { HealthResponse, ReadinessResponse } from '@codeatlas/shared';
import { Router } from 'express';
import type { Db } from '../../lib/db.js';
import { AppError } from '../../lib/errors.js';
import type { Redis } from '../../lib/redis.js';
import { apiVersion } from '../../lib/version.js';
import { checkReadiness } from './service.js';

export function createHealthRouter(deps: { db: Db; redis: Redis }): Router {
  const router = Router();

  /** Liveness probe: the process is up and serving requests. */
  router.get('/', (_req, res) => {
    const body: HealthResponse = { data: { status: 'ok', version: apiVersion } };
    res.json(body);
  });

  /** Readiness probe: the database and Redis are reachable. */
  router.get('/ready', async (_req, res) => {
    const checks = await checkReadiness(deps);

    if (checks.database !== 'ok' || checks.redis !== 'ok') {
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'A required service is unavailable', {
        details: { checks },
      });
    }

    const body: ReadinessResponse = { data: { status: 'ready', checks } };
    res.json(body);
  });

  return router;
}
