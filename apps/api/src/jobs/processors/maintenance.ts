import { REVOKED_REPOSITORY_GRACE_DAYS } from '@codeatlas/shared';
import { recordActivity } from '../../lib/activity.js';
import type { Db } from '../../lib/db.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import {
  InstallationNotFoundError,
  SourceNotAccessibleError,
  type GithubModule,
} from '../../modules/github/index.js';
import type { IndexingService } from '../../modules/indexing/service.js';

export interface MaintenanceDependencies {
  db: Db;
  logger: Logger;
  github: Pick<GithubModule, 'getRepositorySource'>;
  indexing: Pick<IndexingService, 'startRun'>;
}

/** What one reconciliation did, in numbers. */
export interface ReconcileSummary {
  checked: number;
  upToDate: number;
  /** Incremental runs started for repositories that were behind. */
  started: number;
  /** Repositories behind while a run was active: the commit is taken up when it ends. */
  deferred: number;
  /** Not looked at further: GitHub refused, the branch is gone, or this commit failed before. */
  skipped: number;
  /** GitHub could not be reached for these. */
  unreachable: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long each kind of record is kept. */
export const RETENTION = {
  webhookDeliveriesMs: 30 * DAY_MS,
  aiUsageMs: 90 * DAY_MS,
  activityEventsMs: 180 * DAY_MS,
  /** Grace period after access is lost, in case the app was uninstalled by mistake. */
  revokedRepositoryMs: REVOKED_REPOSITORY_GRACE_DAYS * DAY_MS,
} as const;

/** What one purge deleted, in numbers. */
export interface PurgeSummary {
  webhookDeliveries: number;
  aiUsage: number;
  activityEvents: number;
  /** Revoked repositories whose index and chats were deleted. */
  repositoriesPurged: number;
  /** Revoked repositories past the grace period left for the next purge: a run was active. */
  repositoriesDeferred: number;
}

/** GitHub refusing access, as opposed to GitHub being unreachable. */
function isRefusal(error: unknown): boolean {
  return (
    error instanceof SourceNotAccessibleError ||
    error instanceof InstallationNotFoundError ||
    (error instanceof AppError && error.code === 'GITHUB_REAUTH_REQUIRED')
  );
}

export function createMaintenanceProcessor(deps: MaintenanceDependencies) {
  const { db, logger, github, indexing } = deps;

  return {
    /**
     * Catches what was missed: asks GitHub where each indexed repository's tracked branch
     * points, and starts an incremental run for every repository whose index is older.
     * Never changes a repository's access state: a refusal of the installation's token
     * says nothing certain about the owner's access (the same rule as for index runs).
     */
    async reconcile(): Promise<ReconcileSummary> {
      const summary: ReconcileSummary = {
        checked: 0,
        upToDate: 0,
        started: 0,
        deferred: 0,
        skipped: 0,
        unreachable: 0,
      };
      const repositories = await db.repository.findMany({
        where: { status: { in: ['ready', 'indexing'] }, indexedCommitSha: { not: null } },
        orderBy: { id: 'asc' },
      });

      for (const repository of repositories) {
        summary.checked += 1;
        let head: string | null;
        try {
          const source = await github.getRepositorySource({
            userId: repository.userId,
            installationId: repository.installationId,
            owner: repository.owner,
            name: repository.name,
          });
          head = await source.getBranchHead(repository.trackedBranch);
        } catch (error) {
          if (isRefusal(error)) {
            summary.skipped += 1;
          } else {
            summary.unreachable += 1;
          }
          continue;
        }
        if (head === null) {
          // A run started by hand reports the missing branch; one an hour would only repeat it.
          summary.skipped += 1;
          continue;
        }
        if (head === repository.indexedCommitSha) {
          summary.upToDate += 1;
          continue;
        }
        const latest = await db.indexRun.findFirst({
          where: { repositoryId: repository.id },
          orderBy: { id: 'desc' },
          select: { status: true, headCommitSha: true },
        });
        if (latest?.status === 'failed' && latest.headCommitSha === head) {
          // This commit failed already; trying it every hour would fail every hour.
          summary.skipped += 1;
          continue;
        }
        const { run, started } = await indexing.startRun(repository, 'reconcile', {
          mode: 'incremental',
          headSha: head,
        });
        if (started) {
          summary.started += 1;
        } else if (run.status === 'failed') {
          // The queue did not take it; the run says so, and the next pass tries again.
          summary.unreachable += 1;
        } else {
          summary.deferred += 1;
        }
      }

      // Counts only: which repositories these are stays out of the log.
      logger.info({ ...summary }, 'repositories reconciled with GitHub');
      return summary;
    },

    /**
     * Deletes what is past its retention period: old webhook deliveries, AI usage and
     * activity, and the index and chats of every repository whose access was revoked more
     * than seven days ago. The repository row and its run history stay, so the owner still
     * sees what happened and can index it again once access is back.
     */
    async purge(now: Date = new Date()): Promise<PurgeSummary> {
      const before = (ms: number) => new Date(now.getTime() - ms);

      const webhookDeliveries = await db.webhookDelivery.deleteMany({
        where: { receivedAt: { lt: before(RETENTION.webhookDeliveriesMs) } },
      });
      const aiUsage = await db.aiUsage.deleteMany({
        where: { createdAt: { lt: before(RETENTION.aiUsageMs) } },
      });
      const activityEvents = await db.activityEvent.deleteMany({
        where: { createdAt: { lt: before(RETENTION.activityEventsMs) } },
      });

      const revokedBefore = before(RETENTION.revokedRepositoryMs);
      // Only those with something left to delete, so a purged repository is not purged
      // (and recorded in its feed) again every day.
      const candidates = await db.repository.findMany({
        where: {
          status: 'access_revoked',
          accessRevokedAt: { lt: revokedBefore },
          OR: [
            { indexedCommitSha: { not: null } },
            { files: { some: {} } },
            { chatSessions: { some: {} } },
          ],
        },
        select: { id: true },
        orderBy: { id: 'asc' },
      });

      let repositoriesPurged = 0;
      let repositoriesDeferred = 0;
      for (const candidate of candidates) {
        const purged = await db.$transaction(
          async (tx) => {
            // Checked again inside the transaction: access may have come back meanwhile.
            const repository = await tx.repository.findFirst({
              where: {
                id: candidate.id,
                status: 'access_revoked',
                accessRevokedAt: { lt: revokedBefore },
              },
              select: { id: true, userId: true },
            });
            if (repository === null) {
              return null;
            }
            const active = await tx.indexRun.count({
              where: { repositoryId: repository.id, status: { in: ['queued', 'running'] } },
            });
            if (active > 0) {
              return 'deferred' as const;
            }
            // Symbols, chunks (with their vectors), dependencies and references go with
            // their files; messages go with their sessions.
            const files = await tx.file.deleteMany({ where: { repositoryId: repository.id } });
            const chatSessions = await tx.chatSession.deleteMany({
              where: { repositoryId: repository.id },
            });
            // Diagrams name the repository's directories and describe its code.
            const artifacts = await tx.aiArtifact.deleteMany({
              where: { repositoryId: repository.id },
            });
            await tx.repository.update({
              where: { id: repository.id },
              data: {
                indexedCommitSha: null,
                pendingHeadSha: null,
                lastIndexedAt: null,
                embeddingModel: null,
                embeddingDimensions: null,
                fileCount: 0,
                symbolCount: 0,
                chunkCount: 0,
              },
            });
            await recordActivity(tx, {
              repositoryId: repository.id,
              userId: null,
              type: 'repository.purged',
              data: {
                files: files.count,
                chatSessions: chatSessions.count,
                artifacts: artifacts.count,
              },
            });
            return 'purged' as const;
          },
          { maxWait: 10_000, timeout: 5 * 60 * 1000 },
        );
        if (purged === 'purged') {
          repositoriesPurged += 1;
        } else if (purged === 'deferred') {
          repositoriesDeferred += 1;
        }
      }

      const summary: PurgeSummary = {
        webhookDeliveries: webhookDeliveries.count,
        aiUsage: aiUsage.count,
        activityEvents: activityEvents.count,
        repositoriesPurged,
        repositoriesDeferred,
      };
      logger.info({ ...summary }, 'expired data purged');
      return summary;
    },
  };
}
