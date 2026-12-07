import type { AiUsageResponse } from '@codeatlas/shared';
import { Router } from 'express';
import type { Ai } from '../../ai/index.js';
import { nextPacificMidnight } from '../../ai/pacific.js';
import { serviceUnavailable } from '../../lib/errors.js';
import { requireAuth } from '../../middleware/auth.js';

export interface UsageRouterDependencies {
  /** `null` when this server has no AI key. */
  ai: Ai | null;
}

/**
 * `GET /usage`: how much of today's AI quota has been used, per role, against the limits
 * this server keeps to. The quota belongs to the server, not to a user, so every signed-in
 * user sees the same numbers; they say why something is waiting. No per-user data.
 */
export function createUsageRouter(deps: UsageRouterDependencies): Router {
  const { ai } = deps;
  const router = Router();

  router.get('/', requireAuth, async (_req, res) => {
    if (ai === null) {
      const body: AiUsageResponse = {
        data: {
          configured: false,
          resetsAt: nextPacificMidnight(new Date()).toISOString(),
          roles: [],
        },
      };
      res.json(body);
      return;
    }
    let usage: AiUsageResponse['data'];
    try {
      usage = await ai.usage();
    } catch (error) {
      // The counts live in Redis.
      throw serviceUnavailable('Usage is not available right now.', error);
    }
    const body: AiUsageResponse = { data: usage };
    res.json(body);
  });

  return router;
}
