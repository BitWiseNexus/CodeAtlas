import type {
  IndexRun,
  IndexRunDetail,
  IndexRunsQuery,
  IndexRunTrigger,
  IndexRunType,
} from '@codeatlas/shared';
import { Prisma, type Repository as RepositoryRecord } from '../../generated/prisma/client.js';
import type { IndexQueue } from '../../jobs/queues.js';
import { recordActivity } from '../../lib/activity.js';
import type { Db } from '../../lib/db.js';
import { repositoryAccessRevoked, serviceUnavailable } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { GithubModule } from '../github/index.js';
import { failRun, toRunResponse } from './runs.js';

/** Finished runs kept per repository; older ones are deleted when a new run starts. */
const RUNS_KEPT_PER_REPOSITORY = 50;

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export interface IndexingServiceDependencies {
  db: Db;
  logger: Logger;
  queue: IndexQueue;
  github: Pick<GithubModule, 'api'>;
}

export interface StartRunOptions {
  /** `full` downloads the whole snapshot; `incremental` reads only what changed. Default `full`. */
  mode?: IndexRunType;
  /**
   * The commit the trigger saw on the tracked branch. If a run is already active, it is
   * remembered (`pending_head_sha`), and a follow-up run starts when the active one ends.
   */
  headSha?: string;
}

export interface IndexingService {
  /**
   * Starts an index run for the repository and hands it to the worker. If a run is
   * already queued or running, that run is returned instead and `started` is false.
   *
   * A run started without a request (`initial`, `reconcile`) never fails the caller: if
   * the queue cannot be reached the run is recorded as failed and returned. A `manual`
   * start throws `SERVICE_UNAVAILABLE` in that case.
   */
  startRun(
    repository: RepositoryRecord,
    trigger: Exclude<IndexRunTrigger, 'webhook'>,
    options?: StartRunOptions,
  ): Promise<{ run: IndexRun; started: boolean }>;
  /**
   * Called when a run of the repository has ended: if a newer commit was seen while it
   * was active and the index does not reflect it, starts one incremental run for it.
   * Does nothing while another run is active. Returns the run it started, if any.
   */
  startPendingRun(repositoryId: string): Promise<IndexRun | null>;
  /**
   * Asks GitHub, with the owner's own token, whether they can still read the repository.
   * If not, the repository is marked `access_revoked` and `REPOSITORY_ACCESS_REVOKED` is
   * thrown; if access is back, a revoked repository is restored. The visibility GitHub
   * reports is stored, so a repository made private needs the AI acknowledgement.
   */
  verifyAccess(repository: RepositoryRecord): Promise<RepositoryRecord>;
  /** A page of the repository's runs, newest first. */
  listRuns(
    repositoryId: string,
    query: IndexRunsQuery,
  ): Promise<{ runs: IndexRun[]; nextCursor: string | null }>;
  /** One run of the repository with its file summary, or `null` if it has no such run. */
  getRun(repositoryId: string, runId: string): Promise<IndexRunDetail | null>;
  /** The most recent run of each of the given repositories that has one. */
  latestRuns(repositoryIds: readonly string[]): Promise<Map<string, IndexRun>>;
}

export function createIndexingService(deps: IndexingServiceDependencies): IndexingService {
  const { db, logger, queue, github } = deps;

  /** Deletes finished runs beyond the newest `RUNS_KEPT_PER_REPOSITORY`. */
  async function pruneRuns(repositoryId: string): Promise<void> {
    const surplus = await db.indexRun.findMany({
      where: { repositoryId, status: { notIn: ['queued', 'running'] } },
      orderBy: { id: 'desc' },
      skip: RUNS_KEPT_PER_REPOSITORY,
      select: { id: true },
    });
    if (surplus.length > 0) {
      await db.indexRun.deleteMany({ where: { id: { in: surplus.map((run) => run.id) } } });
    }
  }

  function findActiveRun(repositoryId: string) {
    return db.indexRun.findFirst({
      where: { repositoryId, status: { in: ['queued', 'running'] } },
      orderBy: { id: 'desc' },
    });
  }

  const startRun: IndexingService['startRun'] = async (repository, trigger, options = {}) => {
    let record;
    try {
      record = await db.indexRun.create({
        data: { repositoryId: repository.id, type: options.mode ?? 'full', trigger },
      });
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
      // The database allows one active run per repository; hand that one back.
      const active = await findActiveRun(repository.id);
      if (active === null) {
        // It finished between the two statements. The caller may simply try again.
        throw serviceUnavailable('The repository is busy; try again in a moment', error);
      }
      if (options.headSha !== undefined) {
        // The active run may already be past the point where it chose its commit: this
        // one is taken up when it ends.
        await db.repository.updateMany({
          where: { id: repository.id },
          data: { pendingHeadSha: options.headSha },
        });
        // It may also have ended in between, before it could see the remembered commit.
        if ((await findActiveRun(repository.id)) === null) {
          await startPendingRun(repository.id);
        }
      }
      return { run: toRunResponse(active), started: false };
    }

    try {
      await queue.enqueue({ runId: record.id, repositoryId: repository.id });
    } catch (error) {
      logger.warn(
        { runId: record.id, reason: error instanceof Error ? error.message : 'unknown' },
        'could not enqueue the index run',
      );
      await failRun(db, record.id, 'QUEUE_UNAVAILABLE');
      if (trigger === 'manual') {
        throw serviceUnavailable('Indexing is temporarily unavailable', error);
      }
      const failed = await db.indexRun.findUnique({ where: { id: record.id } });
      return { run: toRunResponse(failed ?? record), started: false };
    }

    await pruneRuns(repository.id).catch((error: unknown) => {
      logger.warn(
        { reason: error instanceof Error ? error.message : 'unknown' },
        'could not prune old index runs',
      );
    });
    logger.info(
      { runId: record.id, repositoryId: repository.id, trigger, type: record.type },
      'index run queued',
    );
    return { run: toRunResponse(record), started: true };
  };

  async function startPendingRun(repositoryId: string): Promise<IndexRun | null> {
    const repository = await db.repository.findUnique({ where: { id: repositoryId } });
    const pending = repository?.pendingHeadSha ?? null;
    if (repository === null || pending === null) {
      return null;
    }
    if ((await findActiveRun(repositoryId)) !== null) {
      // That run takes it up when it ends.
      return null;
    }
    // Cleared only where it is still this commit, so two callers cannot both take it.
    const taken = await db.repository.updateMany({
      where: { id: repositoryId, pendingHeadSha: pending },
      data: { pendingHeadSha: null },
    });
    if (
      taken.count === 0 ||
      pending === repository.indexedCommitSha ||
      repository.status === 'access_revoked' ||
      repository.status === 'deleting'
    ) {
      return null;
    }
    // Recorded as `reconcile`: it brings the index up to a commit seen while it was busy.
    const { run, started } = await startRun(repository, 'reconcile', { mode: 'incremental' });
    return started ? run : null;
  }

  return {
    startRun,
    startPendingRun,

    async verifyAccess(repository) {
      const info = await github.api.getRepository(
        repository.userId,
        repository.owner,
        repository.name,
      );
      const stillReadable =
        info !== null &&
        // A different repository now answers to this name.
        info.githubRepoId === repository.githubRepoId &&
        // A repository connected by address was public; made private, it needs an installation.
        (!info.isPrivate || repository.installationId !== null);

      if (!stillReadable) {
        if (repository.status !== 'access_revoked') {
          await db.$transaction(async (tx) => {
            await tx.repository.update({
              where: { id: repository.id },
              data: { status: 'access_revoked' },
            });
            await recordActivity(tx, {
              repositoryId: repository.id,
              userId: repository.userId,
              type: 'repository.access_revoked',
            });
          });
          logger.info({ repositoryId: repository.id }, 'repository access revoked');
        }
        throw repositoryAccessRevoked();
      }

      if (info.isPrivate !== repository.isPrivate) {
        // From here on a private repository needs the acknowledgement before any of its
        // code is sent to Gemini (`allowsAiProcessing`).
        logger.info(
          { repositoryId: repository.id, isPrivate: info.isPrivate },
          'repository visibility changed',
        );
      }
      return db.repository.update({
        where: { id: repository.id },
        data: {
          accessCheckedAt: new Date(),
          isPrivate: info.isPrivate,
          ...(repository.status === 'access_revoked'
            ? { status: repository.indexedCommitSha === null ? 'pending' : 'ready' }
            : {}),
        },
      });
    },

    async listRuns(repositoryId, { limit, cursor }) {
      // IDs are UUIDv7, so ordering by ID is ordering by creation time.
      const rows = await db.indexRun.findMany({
        where: { repositoryId, ...(cursor === undefined ? {} : { id: { lt: cursor } }) },
        orderBy: { id: 'desc' },
        take: limit + 1,
      });
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        runs: page.map(toRunResponse),
        nextCursor: rows.length > limit && last !== undefined ? last.id : null,
      };
    },

    async getRun(repositoryId, runId) {
      const record = await db.indexRun.findFirst({ where: { id: runId, repositoryId } });
      if (record === null) {
        return null;
      }
      const groups = await db.file.groupBy({
        by: ['skipReason'],
        where: { repositoryId, lastIndexRunId: runId },
        _count: { _all: true },
      });
      let indexable = 0;
      const skipped: { reason: string; count: number }[] = [];
      for (const group of groups) {
        if (group.skipReason === null) {
          indexable += group._count._all;
        } else {
          skipped.push({ reason: group.skipReason, count: group._count._all });
        }
      }
      skipped.sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
      return { ...toRunResponse(record), files: { indexable, skipped } };
    },

    async latestRuns(repositoryIds) {
      if (repositoryIds.length === 0) {
        return new Map();
      }
      const rows = await db.indexRun.findMany({
        where: { repositoryId: { in: [...repositoryIds] } },
        orderBy: [{ repositoryId: 'asc' }, { id: 'desc' }],
        distinct: ['repositoryId'],
      });
      return new Map(rows.map((row) => [row.repositoryId, toRunResponse(row)]));
    },
  };
}
