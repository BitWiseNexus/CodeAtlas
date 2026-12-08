import {
  analysisRunsQuerySchema,
  artifactsQuerySchema,
  startAnalysisBodySchema,
  type AnalysisRunResponse,
  type AnalysisRunsResponse,
  type ArtifactResponse,
  type ArtifactsResponse,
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
import type { AnalysisService } from './service.js';

/**
 * Starting analyses: ten an hour for each repository (`API_SPECIFICATION.md` §7). A run whose
 * diagram has not changed makes no AI call, but every run reads the whole graph.
 */
const START_ANALYSIS_RATE_LIMIT = {
  name: 'analysis-start',
  limit: 10,
  windowMs: 60 * 60 * 1000,
} as const;

const runParamsSchema = z.strictObject({ repositoryId: z.uuid(), runId: z.uuid() });
const artifactParamsSchema = z.strictObject({ repositoryId: z.uuid(), artifactId: z.uuid() });

export interface AnalysisRouterDependencies {
  analysis: AnalysisService;
  requireRepositoryAccess: RequireRepositoryAccess;
  redis: Redis;
  logger: Logger;
}

/** Routes under `/repositories/:repositoryId/analyses` and `…/artifacts`. */
export function createAnalysisRouter(deps: AnalysisRouterDependencies): Router {
  const { analysis, requireRepositoryAccess, redis, logger } = deps;
  const router = Router();

  router.use(requireAuth);

  const startLimiter = rateLimit({
    redis,
    logger,
    ...START_ANALYSIS_RATE_LIMIT,
    // Runs after the ownership check, so only the owner can use up a repository's budget.
    key: (_req, res) => `repository:${loadedRepository(res).id}`,
  });

  router.post(
    '/:repositoryId/analyses',
    requireRepositoryAccess(),
    startLimiter,
    validate({ body: startAnalysisBodySchema }, async ({ body }, _req, res) => {
      // The guard let only the owner through: the owner is the one asking.
      const repository = loadedRepository(res);
      const { run, started } = await analysis.start(repository, repository.userId, body);
      const response: AnalysisRunResponse = { data: run };
      // 202: the work happens in the background. 200: the same run was already under way.
      res.status(started ? 202 : 200).json(response);
    }),
  );

  router.get(
    '/:repositoryId/analyses',
    requireRepositoryAccess(),
    validate({ query: analysisRunsQuerySchema }, async ({ query }, _req, res) => {
      const { runs, nextCursor } = await analysis.listRuns(loadedRepository(res).id, query);
      const body: AnalysisRunsResponse = { data: runs, meta: { nextCursor } };
      res.json(body);
    }),
  );

  router.get(
    '/:repositoryId/analyses/:runId',
    requireRepositoryAccess(),
    validate({ params: runParamsSchema }, async ({ params }, _req, res) => {
      // Looked up through the repository, so a run of another repository does not exist here.
      const run = await analysis.getRun(loadedRepository(res).id, params.runId);
      if (run === null) {
        throw notFound('Analysis run not found');
      }
      const body: AnalysisRunResponse = { data: run };
      res.json(body);
    }),
  );

  router.get(
    '/:repositoryId/artifacts',
    requireRepositoryAccess(),
    validate({ query: artifactsQuerySchema }, async ({ query }, _req, res) => {
      const artifacts = await analysis.listArtifacts(loadedRepository(res), query);
      const body: ArtifactsResponse = { data: artifacts };
      res.json(body);
    }),
  );

  router.get(
    '/:repositoryId/artifacts/:artifactId',
    requireRepositoryAccess(),
    validate({ params: artifactParamsSchema }, async ({ params }, _req, res) => {
      const artifact = await analysis.getArtifact(loadedRepository(res), params.artifactId);
      if (artifact === null) {
        throw notFound('Artifact not found');
      }
      const body: ArtifactResponse = { data: artifact };
      res.json(body);
    }),
  );

  return router;
}
