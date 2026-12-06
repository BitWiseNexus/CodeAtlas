import {
  connectRepositoryBodySchema,
  updateRepositoryBodySchema,
  type RepositoriesResponse,
  type RepositoryResponse,
} from '@codeatlas/shared';
import { Router } from 'express';
import { unauthenticated } from '../../lib/errors.js';
import { requireAuth } from '../../middleware/auth.js';
import {
  loadedRepository,
  type RequireRepositoryAccess,
} from '../../middleware/repositoryAccess.js';
import { validate } from '../../middleware/validate.js';
import type { RepositoriesService } from './service.js';

export interface RepositoriesRouterDependencies {
  repositories: RepositoriesService;
  requireRepositoryAccess: RequireRepositoryAccess;
}

export function createRepositoriesRouter(deps: RepositoriesRouterDependencies): Router {
  const { repositories, requireRepositoryAccess } = deps;
  const router = Router();

  router.use(requireAuth);

  router.get('/', async (_req, res) => {
    const session = res.locals.session;
    if (session === undefined) {
      throw unauthenticated();
    }
    const body: RepositoriesResponse = { data: await repositories.list(session.userId) };
    res.json(body);
  });

  router.post(
    '/',
    validate({ body: connectRepositoryBodySchema }, async ({ body: input }, _req, res) => {
      const session = res.locals.session;
      if (session === undefined) {
        throw unauthenticated();
      }
      const body: RepositoryResponse = {
        data: await repositories.connect(session.userId, input),
      };
      res.status(201).json(body);
    }),
  );

  // A repository whose GitHub access was revoked can still be looked at and disconnected.
  router.get(
    '/:repositoryId',
    requireRepositoryAccess({ allowRevoked: true }),
    async (_req, res) => {
      const body: RepositoryResponse = {
        data: await repositories.toResponse(loadedRepository(res)),
      };
      res.json(body);
    },
  );

  router.patch(
    '/:repositoryId',
    // Ownership first: someone else's repository answers 404 whatever the body says.
    requireRepositoryAccess(),
    validate({ body: updateRepositoryBodySchema }, async ({ body: input }, _req, res) => {
      const body: RepositoryResponse = {
        data: await repositories.update(loadedRepository(res), input),
      };
      res.json(body);
    }),
  );

  router.delete(
    '/:repositoryId',
    requireRepositoryAccess({ allowRevoked: true }),
    async (_req, res) => {
      await repositories.remove(loadedRepository(res));
      res.status(204).end();
    },
  );

  return router;
}
