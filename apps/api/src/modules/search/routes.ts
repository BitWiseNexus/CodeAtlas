import { searchBodySchema, type SearchResponse } from '@codeatlas/shared';
import { Router } from 'express';
import type { Logger } from '../../lib/logger.js';
import type { Redis } from '../../lib/redis.js';
import { requireAuth } from '../../middleware/auth.js';
import { rateLimit } from '../../middleware/rateLimit.js';
import {
  loadedRepository,
  type RequireRepositoryAccess,
} from '../../middleware/repositoryAccess.js';
import { validate } from '../../middleware/validate.js';
import type { SearchService } from './service.js';

/** A search may cost a call to the AI service: thirty a minute for each user. */
const SEARCH_RATE_LIMIT = { name: 'search', limit: 30, windowMs: 60_000 } as const;

export interface SearchRouterDependencies {
  search: SearchService;
  requireRepositoryAccess: RequireRepositoryAccess;
  redis: Redis;
  logger: Logger;
}

/**
 * `POST /repositories/:repositoryId/search`. A `POST` because the search text may be long
 * and must not end up in a URL, which proxies and browsers keep; it changes nothing.
 */
export function createSearchRouter(deps: SearchRouterDependencies): Router {
  const { search, requireRepositoryAccess, redis, logger } = deps;
  const router = Router();

  router.use(requireAuth);

  const limiter = rateLimit({
    redis,
    logger,
    ...SEARCH_RATE_LIMIT,
    key: (_req, res) => `user:${res.locals.session?.userId ?? 'unknown'}`,
  });

  router.post(
    '/:repositoryId/search',
    requireRepositoryAccess(),
    limiter,
    validate({ body: searchBodySchema }, async ({ body }, _req, res) => {
      const repository = loadedRepository(res);
      const outcome = await search.search(repository, repository.userId, body);
      const response: SearchResponse = {
        data: outcome.results,
        meta: {
          mode: body.mode,
          semantic: outcome.semantic,
          embeddedChunks: outcome.embeddedChunks,
          totalChunks: outcome.totalChunks,
        },
      };
      res.json(response);
    }),
  );

  return router;
}
