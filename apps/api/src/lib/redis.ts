import { Redis } from 'ioredis';
import type { Logger } from './logger.js';

export type { Redis };

/**
 * Creates the Redis client used by request-path code (rate limiting now, sessions later).
 *
 * It is tuned to fail fast: when Redis is unreachable, commands reject immediately instead
 * of queueing, so a Redis outage never makes HTTP requests hang. Background queues
 * (Phase 5) need different settings and will create their own connections.
 */
export function createRedis(url: string, logger: Logger): Redis {
  const redis = new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 5_000,
  });

  // Without a listener ioredis prints raw errors itself. Log the message only.
  redis.on('error', (error: Error) => {
    logger.warn({ reason: error.message }, 'Redis connection error');
  });

  return redis;
}

/** Resolves once the client can accept commands. Rejects if that takes too long. */
export function waitForRedis(redis: Redis, timeoutMs = 5_000): Promise<void> {
  if (redis.status === 'ready') {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      redis.off('ready', onReady);
      reject(new Error(`Redis was not ready within ${String(timeoutMs)} ms`));
    }, timeoutMs);

    function onReady(): void {
      clearTimeout(timer);
      resolve();
    }

    redis.once('ready', onReady);
  });
}
