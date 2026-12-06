import type { HealthResponse } from '@codeatlas/shared';
import { Router } from 'express';
import { apiVersion } from '../../lib/version.js';

export const healthRouter = Router();

/** Liveness probe: the process is up and serving requests. */
healthRouter.get('/', (_req, res) => {
  const body: HealthResponse = { data: { status: 'ok', version: apiVersion } };
  res.json(body);
});
