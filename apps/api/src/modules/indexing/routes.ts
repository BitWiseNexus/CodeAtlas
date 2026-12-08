import {
  indexRunsQuerySchema,
  startIndexRunBodySchema,
  type IndexRunDetailResponse,
  type IndexRunResponse,
  type IndexRunsResponse,
} from '@codeatlas/shared';
import { Router } from 'express';
import { z } from 'zod';
import { notFound } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { Redis } from '../../lib/redis.js';
import { requireAuth } from '../../middleware/auth.js';
import { rateLimit } from '../../middleware/rateLimit.js';
import {
  loadedRepository,
  type RequireRepositoryAccess,
} from '../../middleware/repositoryAccess.js';
import { validate } from '../../middleware/validate.js';
import type { IndexingService } from './service.js';

/** Starting runs is the expensive request here: ten an hour for each repository. */
const START_RUN_RATE_LIMIT = { name: 'index-start', limit: 10, windowMs: 60 * 60 * 1000 } as const;

/** The body is optional: a request without one starts a full run. */
const startRunBodySchema = startIndexRunBodySchema.default({ mode: 'full' });

const runParamsSchema = z.strictObject({ repositoryId: z.uuid(), runId: z.uuid() });

export interface IndexingRouterDependencies {
  indexing: IndexingService;
  requireRepositoryAccess: RequireRepositoryAccess;
  redis: Redis;
  logger: Logger;
}

/** Routes under `/repositories/:repositoryId/index-runs`. */
export function createIndexingRouter(deps: IndexingRouterDependencies): Router {
  const { indexing, requireRepositoryAccess, redis, logger } = deps;
  const router = Router();

  router.use(requireAuth);

  const startLimiter = rateLimit({
    redis,
    logger,
    ...START_RUN_RATE_LIMIT,
    // Runs after the ownership check, so only the owner can use up a repository's budget.
    key: (_req, res) => `repository:${loadedRepository(res).id}`,
  });

  router.post(
    '/:repositoryId/index-runs',
    // A revoked repository is let through to this point only: the access check below
    // either restores it or answers with the same 403 the guard would have given.
    requireRepositoryAccess({ allowRevoked: true }),
    startLimiter,
    validate({ body: startRunBodySchema }, async ({ body }, _req, res) => {
      const repository = await indexing.verifyAccess(loadedRepository(res));
      const { run, started } = await indexing.startRun(repository, 'manual', { mode: body.mode });
      const response: IndexRunResponse = { data: run };
      // 202: the work happens in the background. 200: a run was already under way.
      res.status(started ? 202 : 200).json(response);
    }),
  );

  router.get(
    '/:repositoryId/index-runs',
    requireRepositoryAccess(),
    validate({ query: indexRunsQuerySchema }, async ({ query }, _req, res) => {
      const { runs, nextCursor } = await indexing.listRuns(loadedRepository(res).id, query);
      const body: IndexRunsResponse = { data: runs, meta: { nextCursor } };
      res.json(body);
    }),
  );

  router.get(
    '/:repositoryId/index-runs/:runId',
    requireRepositoryAccess(),
    validate({ params: runParamsSchema }, async ({ params }, _req, res) => {
      // Looked up through the repository, so a run of another repository does not exist here.
      const run = await indexing.getRun(loadedRepository(res).id, params.runId);
      if (run === null) {
        throw notFound('Index run not found');
      }
      const body: IndexRunDetailResponse = { data: run };
      res.json(body);
    }),
  );

  return router;
}
