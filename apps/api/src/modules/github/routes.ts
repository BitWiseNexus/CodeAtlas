import {
  connectableRepositoriesQuerySchema,
  type GithubInstallationsResponse,
} from '@codeatlas/shared';
import { Router } from 'express';
import { z } from 'zod';
import { unauthenticated } from '../../lib/errors.js';
import { requireAuth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import type { GithubDiscoveryService } from './service.js';

const installationParamsSchema = z.strictObject({ installationId: z.uuid() });

export interface GithubRouterDependencies {
  discovery: GithubDiscoveryService;
}

/** Routes that show a user what GitHub lets them connect. Nothing here changes anything. */
export function createGithubRouter(deps: GithubRouterDependencies): Router {
  const { discovery } = deps;
  const router = Router();

  router.use(requireAuth);

  router.get('/installations', async (_req, res) => {
    const session = res.locals.session;
    if (session === undefined) {
      throw unauthenticated();
    }
    const body: GithubInstallationsResponse = {
      data: await discovery.listInstallations(session.userId),
    };
    res.json(body);
  });

  router.get(
    '/installations/:installationId/repositories',
    validate(
      { params: installationParamsSchema, query: connectableRepositoriesQuerySchema },
      async ({ params, query }, _req, res) => {
        const session = res.locals.session;
        if (session === undefined) {
          throw unauthenticated();
        }
        res.json(await discovery.listRepositories(session.userId, params.installationId, query));
      },
    ),
  );

  return router;
}
