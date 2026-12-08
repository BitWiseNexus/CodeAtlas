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
  };
}
