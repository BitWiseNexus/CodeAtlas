import type { DependencyStatus, ReadinessChecks } from '@codeatlas/shared';
import type { Db } from '../../lib/db.js';
import type { Redis } from '../../lib/redis.js';

/** A dependency that has not answered within this time counts as down. */
const CHECK_TIMEOUT_MS = 2_000;

async function probe(check: () => Promise<unknown>): Promise<DependencyStatus> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('timed out'));
    }, CHECK_TIMEOUT_MS);
  });

  try {
    await Promise.race([check(), timeout]);
    return 'ok';
  } catch {
    // The reason is deliberately dropped: it can contain hosts and credentials,
    // and this result is returned to unauthenticated callers.
    return 'down';
  } finally {
    clearTimeout(timer);
  }
}

/** Checks, in parallel, that the database and Redis answer a trivial command. */
export async function checkReadiness(deps: { db: Db; redis: Redis }): Promise<ReadinessChecks> {
  const [database, redis] = await Promise.all([
    probe(() => deps.db.$queryRaw`SELECT 1`),
    probe(() => deps.redis.ping()),
  ]);
  return { database, redis };
}
