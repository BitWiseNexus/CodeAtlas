import { recordActivity } from '../../lib/activity.js';
import type { Db } from '../../lib/db.js';
import type { Logger } from '../../lib/logger.js';

/** Why CodeAtlas concluded it may no longer read a repository. Stored in the activity feed. */
export type RevocationReason =
  /** The owner's own token no longer reaches it (the check of a run started by hand). */
  | 'access_check'
  /** The GitHub App was uninstalled from the account. */
  | 'installation_deleted'
  /** The installation was suspended. */
  | 'installation_suspended'
  /** The repository was taken out of the installation's selection. */
  | 'repository_removed'
  /** A repository connected by address became private, so it may not be read without an installation. */
  | 'repository_privatized';

/**
 * Marks the given repositories `access_revoked`, from now on. Repositories already revoked
 * or being deleted are left as they are, so the moment of revocation (from which the purge
 * grace period runs) and the activity entry are written once. Returns how many changed.
 */
export async function revokeAccess(
  db: Db,
  logger: Logger,
  repositoryIds: readonly string[],
  reason: RevocationReason,
): Promise<number> {
  if (repositoryIds.length === 0) {
    return 0;
  }
  const revoked = await db.$transaction(async (tx) => {
    const targets = await tx.repository.findMany({
      where: { id: { in: [...repositoryIds] }, status: { notIn: ['access_revoked', 'deleting'] } },
      select: { id: true, userId: true },
    });
    if (targets.length === 0) {
      return [];
    }
    await tx.repository.updateMany({
      where: { id: { in: targets.map((target) => target.id) } },
      // A remembered commit would start a run that can only fail.
      data: { status: 'access_revoked', accessRevokedAt: new Date(), pendingHeadSha: null },
    });
    for (const target of targets) {
      await recordActivity(tx, {
        repositoryId: target.id,
        userId: target.userId,
        type: 'repository.access_revoked',
        data: { reason },
      });
    }
    return targets;
  });
  for (const repository of revoked) {
    logger.info({ repositoryId: repository.id, reason }, 'repository access revoked');
  }
  return revoked.length;
}
