import {
  fileDependentsQuerySchema,
  graphQuerySchema,
  type DependencyGraphResponse,
  type FileDependenciesResponse,
  type FileDependentsResponse,
} from '@codeatlas/shared';
import { Router } from 'express';
import { z } from 'zod';
import { notFound } from '../../lib/errors.js';
import { requireAuth } from '../../middleware/auth.js';
import {
  loadedRepository,
  type RequireRepositoryAccess,
} from '../../middleware/repositoryAccess.js';
import { validate } from '../../middleware/validate.js';
import type { GraphService } from './service.js';

const fileParamsSchema = z.strictObject({ repositoryId: z.uuid(), fileId: z.uuid() });

export interface GraphRouterDependencies {
  graph: GraphService;
  requireRepositoryAccess: RequireRepositoryAccess;
}

/**
 * Routes for the dependency graph: what a file imports, what imports it, and the graph of
 * a repository. Files are always looked up through the repository the guard loaded, so an
 * ID from another repository does not exist here.
 */
export function createGraphRouter(deps: GraphRouterDependencies): Router {
  const { graph, requireRepositoryAccess } = deps;
  const router = Router();

  router.use(requireAuth);

  router.get(
    '/:repositoryId/files/:fileId/dependencies',
    requireRepositoryAccess(),
    validate({ params: fileParamsSchema }, async ({ params }, _req, res) => {
      const dependencies = await graph.getDependencies(loadedRepository(res).id, params.fileId);
      if (dependencies === null) {
        throw notFound('File not found');
      }
      const body: FileDependenciesResponse = { data: dependencies };
      res.json(body);
    }),
  );

  router.get(
    '/:repositoryId/files/:fileId/dependents',
    requireRepositoryAccess(),
    validate(
      { params: fileParamsSchema, query: fileDependentsQuerySchema },
      async ({ params, query }, _req, res) => {
        const dependents = await graph.getDependents(
          loadedRepository(res).id,
          params.fileId,
          query.depth,
        );
        if (dependents === null) {
          throw notFound('File not found');
        }
        const body: FileDependentsResponse = { data: dependents };
        res.json(body);
      },
    ),
  );

  router.get(
    '/:repositoryId/graph',
    requireRepositoryAccess(),
    validate({ query: graphQuerySchema }, async ({ query }, _req, res) => {
      const body: DependencyGraphResponse = {
        data: await graph.getGraph(loadedRepository(res).id, query),
      };
      res.json(body);
    }),
  );

  return router;
}
