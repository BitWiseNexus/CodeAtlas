import type { Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import { rateLimited } from '../lib/errors.js';
import type { Logger } from '../lib/logger.js';
import type { Redis } from '../lib/redis.js';

/**
 * Fixed-window counter. Increments the key and sets its expiry on first use in one atomic
 * step, so a crash between the two commands cannot leave a counter that never expires.
 * Returns `[count, millisecondsUntilReset]`.
 */
const INCREMENT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { count, ttl }
`;

const scriptResultSchema = z.tuple([z.number(), z.number()]);

export interface RateLimitOptions {
  redis: Redis;
  logger: Logger;
  /** Identifies this limiter in Redis keys, e.g. `global` or `chat`. */
  name: string;
  /** Maximum number of requests per window for one client. */
  limit: number;
  windowMs: number;
  /**
   * Identifies the client. Defaults to the remote address. A limiter that runs after
   * `loadSession` can use `res.locals.session` to count per signed-in user instead.
   */
  key?: (req: Request, res: Response) => string;
}

/**
 * Redis-backed rate limiter shared by every API process.
 *
 * Sets `RateLimit-*` headers on every response and answers `429` with `Retry-After` once
 * the limit is exceeded. If Redis is unreachable the request is **allowed** (and a warning
 * logged): a Redis outage should degrade protection, not take the API down.
 */
export function rateLimit(options: RateLimitOptions): RequestHandler {
  const { redis, logger, name, limit, windowMs } = options;
  const clientKey = options.key ?? ((req: Request) => req.ip ?? 'unknown');

  return async (req, res, next) => {
    let count: number;
    let ttlMs: number;

    try {
      const result: unknown = await redis.eval(
        INCREMENT_SCRIPT,
        1,
        `ratelimit:${name}:${clientKey(req, res)}`,
        windowMs,
      );
      [count, ttlMs] = scriptResultSchema.parse(result);
    } catch (error) {
      logger.warn(
        { limiter: name, reason: error instanceof Error ? error.message : 'unknown error' },
        'rate limiter unavailable; allowing request',
      );
      next();
      return;
    }

    const resetSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
    res.setHeader('RateLimit-Limit', limit);
    res.setHeader('RateLimit-Remaining', Math.max(0, limit - count));
    res.setHeader('RateLimit-Reset', resetSeconds);

    if (count > limit) {
      res.setHeader('Retry-After', resetSeconds);
      next(rateLimited(resetSeconds));
      return;
    }

    next();
  };
}
