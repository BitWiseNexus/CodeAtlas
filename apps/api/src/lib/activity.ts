import type { Prisma } from '../generated/prisma/client.js';
import type { DbClient } from './db.js';

/** What can appear in a repository's activity feed so far. */
export type ActivityType =
  | 'repository.connected'
  | 'repository.access_revoked'
  | 'repository.purged'
  | 'push.received'
  | 'index.completed'
  | 'index.failed'
  | 'analysis.completed'
  | 'analysis.failed';

export interface ActivityInput {
  repositoryId: string;
  /** The user who caused it; omitted for things the system did on its own. */
  userId?: string | null;
  type: ActivityType;
  /** Small, non-sensitive details: IDs, counts, codes. Never source code or tokens. */
  data?: Prisma.InputJsonObject;
}

/** Appends one entry to a repository's activity feed. Accepts a transaction handle. */
export async function recordActivity(db: DbClient, input: ActivityInput): Promise<void> {
  await db.activityEvent.create({
    data: {
      repositoryId: input.repositoryId,
      userId: input.userId ?? null,
      type: input.type,
      data: input.data ?? {},
    },
  });
}
