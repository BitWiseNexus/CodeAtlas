import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IndexRunErrorCode } from '@codeatlas/shared';
import type { ParseStatus, Prisma } from '../../generated/prisma/client.js';
import { recordActivity } from '../../lib/activity.js';
import type { Db } from '../../lib/db.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import {
  InstallationNotFoundError,
  SourceNotAccessibleError,
  type GithubModule,
} from '../github/index.js';
import {
  ArchiveDownloadError,
  ArchiveRejectedError,
  extractArchive,
  type ArchiveLimits,
  type SnapshotFile,
} from './archive.js';
import { detectLanguage, inspectContent } from './filter.js';
import { failRun, RUN_ERROR_MESSAGES } from './runs.js';

/** Every snapshot is unpacked into its own directory with this prefix under the temp root. */
export const TEMP_DIRECTORY_PREFIX = 'codeatlas-index-';

/** How often, at most, progress is written to the run while files stream past. */
const PROGRESS_INTERVAL_MS = 500;
/** Rows per statement when writing files. */
const BATCH_SIZE = 500;

/**
 * The attempt failed for a reason that may pass (GitHub unreachable, for example). The
 * run is left active so the queue can try again.
 */
export class RetryableRunError extends Error {
  constructor(readonly code: IndexRunErrorCode) {
    super(`Index run attempt failed: ${code}`);
    this.name = 'RetryableRunError';
  }
}

/** The run stopped being active under us: its repository was disconnected, or it was ended elsewhere. */
class RunGoneError extends Error {}

/** A reason to end the run that retrying cannot change. */
class RunFailure extends Error {
  constructor(readonly code: IndexRunErrorCode) {
    super(RUN_ERROR_MESSAGES[code]);
  }
}

interface FileState {
  path: string;
  language: string | null;
  sizeBytes: number;
  lineCount: number;
  blobSha: string;
  parseStatus: ParseStatus;
  skipReason: string | null;
}

export interface IndexOrchestratorDependencies {
  db: Db;
  logger: Logger;
  github: Pick<GithubModule, 'getRepositorySource'>;
  limits: ArchiveLimits;
  /** Where snapshots are unpacked. Defaults to the operating system's temp directory. */
  tempRoot?: string;
}

export interface IndexOrchestrator {
  /**
   * Performs an index run: downloads the tracked branch's snapshot, decides which files
   * to index and records them. Safe to call again for the same run; a run that is no
   * longer active is left alone.
   *
   * Ends the run itself, as completed or failed. The one exception is a failure that may
   * be temporary while more attempts remain (`finalAttempt` false): then it throws
   * `RetryableRunError` and leaves the run active.
   */
  run(runId: string, options: { finalAttempt: boolean }): Promise<void>;
}

function classify(error: unknown): { code: IndexRunErrorCode; retryable: boolean; known: boolean } {
  if (error instanceof RunFailure) {
    return { code: error.code, retryable: false, known: true };
  }
  if (error instanceof ArchiveRejectedError) {
    return { code: error.code, retryable: false, known: true };
  }
  if (error instanceof SourceNotAccessibleError || error instanceof InstallationNotFoundError) {
    return { code: 'REPOSITORY_NOT_ACCESSIBLE', retryable: false, known: true };
  }
  if (error instanceof AppError && error.code === 'GITHUB_REAUTH_REQUIRED') {
    return { code: 'REPOSITORY_NOT_ACCESSIBLE', retryable: false, known: true };
  }
  if (error instanceof ArchiveDownloadError) {
    return { code: 'GITHUB_UNAVAILABLE', retryable: true, known: true };
  }
  if (
    error instanceof AppError &&
    (error.code === 'GITHUB_UNAVAILABLE' || error.code === 'SERVICE_UNAVAILABLE')
  ) {
    return { code: 'GITHUB_UNAVAILABLE', retryable: true, known: true };
  }
  return { code: 'INTERNAL_ERROR', retryable: true, known: false };
}

function batches<T>(items: readonly T[]): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < items.length; start += BATCH_SIZE) {
    result.push(items.slice(start, start + BATCH_SIZE));
  }
  return result;
}

export function createIndexOrchestrator(deps: IndexOrchestratorDependencies): IndexOrchestrator {
  const { db, logger, github, limits } = deps;
  const tempRoot = deps.tempRoot ?? os.tmpdir();

  /** Writes to the run only while it is still running; otherwise the work is abandoned. */
  async function updateRun(runId: string, data: Prisma.IndexRunUpdateManyMutationInput) {
    const result = await db.indexRun.updateMany({ where: { id: runId, status: 'running' }, data });
    if (result.count === 0) {
      throw new RunGoneError();
    }
  }

  /**
   * Reports how many files have been handled, at most every `PROGRESS_INTERVAL_MS` and
   * never with two writes in flight. Progress is best effort: a failed write is ignored.
   */
  function createProgressReporter(runId: string) {
    let lastWrite = 0;
    let inFlight: Promise<void> = Promise.resolve();
    let busy = false;
    return {
      report(filesProcessed: number): void {
        const now = Date.now();
        if (busy || now - lastWrite < PROGRESS_INTERVAL_MS) {
          return;
        }
        busy = true;
        lastWrite = now;
        inFlight = db.indexRun
          .updateMany({ where: { id: runId, status: 'running' }, data: { filesProcessed } })
          .then(
            () => undefined,
            () => undefined,
          )
          .finally(() => {
            busy = false;
          });
      },
      /** Waits for a write in flight, so a later definitive write is not overtaken. */
      settle: () => inFlight,
    };
  }

  /** Applies the content rules to the files that were kept and builds their final records. */
  async function filterSnapshot(
    snapshot: readonly SnapshotFile[],
    onProgress: (done: number) => void,
  ): Promise<FileState[]> {
    const states: FileState[] = [];
    for (const file of snapshot) {
      let skipReason: string | null = file.skipReason;
      let lineCount = 0;
      if (file.localPath !== null) {
        const verdict = inspectContent(await readFile(file.localPath));
        skipReason = verdict.skipReason;
        lineCount = verdict.lineCount;
      }
      states.push({
        path: file.path,
        language: detectLanguage(file.path),
        sizeBytes: file.sizeBytes,
        lineCount,
        blobSha: file.blobSha,
        // Nothing is parsed yet; accepted files wait for the parsing stage.
        parseStatus: skipReason === null ? 'pending' : 'skipped',
        skipReason,
      });
      onProgress(states.length);
    }
    return states;
  }

  /**
   * Makes the `files` table match the snapshot and ends the run, in one transaction, so a
   * reader never sees half of an index. Rows of unchanged files keep their IDs.
   */
  async function persist(
    runId: string,
    repositoryId: string,
    headCommitSha: string,
    states: readonly FileState[],
  ): Promise<{ changed: number; indexable: number }> {
    return db.$transaction(
      async (tx) => {
        const existing = new Map(
          (
            await tx.file.findMany({
              where: { repositoryId },
              select: {
                id: true,
                path: true,
                language: true,
                sizeBytes: true,
                lineCount: true,
                blobSha: true,
                parseStatus: true,
                skipReason: true,
              },
            })
          ).map((row) => [row.path, row]),
        );

        const created: FileState[] = [];
        const updated: { id: string; state: FileState }[] = [];
        const unchangedIds: string[] = [];
        for (const state of states) {
          const row = existing.get(state.path);
          if (row === undefined) {
            created.push(state);
            continue;
          }
          existing.delete(state.path);
          const skippedBefore = row.parseStatus === 'skipped';
          const skippedNow = state.parseStatus === 'skipped';
          if (
            row.blobSha !== state.blobSha ||
            skippedBefore !== skippedNow ||
            row.skipReason !== state.skipReason ||
            row.language !== state.language
          ) {
            updated.push({ id: row.id, state });
          } else {
            unchangedIds.push(row.id);
          }
        }
        // Whatever is left was in the previous index and is not in this snapshot.
        const removedIds = [...existing.values()].map((row) => row.id);

        for (const batch of batches(removedIds)) {
          await tx.file.deleteMany({ where: { id: { in: batch } } });
        }
        for (const batch of batches(created)) {
          await tx.file.createMany({
            data: batch.map((state) => ({ ...state, repositoryId, lastIndexRunId: runId })),
          });
        }
        for (const { id, state } of updated) {
          await tx.file.update({ where: { id }, data: { ...state, lastIndexRunId: runId } });
        }
        for (const batch of batches(unchangedIds)) {
          await tx.file.updateMany({
            where: { id: { in: batch } },
            data: { lastIndexRunId: runId },
          });
        }

        const changed = created.length + updated.length + removedIds.length;
        const indexable = states.filter((state) => state.parseStatus !== 'skipped').length;
        const now = new Date();

        const ended = await tx.indexRun.updateMany({
          where: { id: runId, status: 'running' },
          data: {
            status: 'completed',
            stage: null,
            filesTotal: states.length,
            filesProcessed: states.length,
            filesChanged: changed,
            finishedAt: now,
          },
        });
        if (ended.count === 0) {
          throw new RunGoneError();
        }
        await tx.repository.updateMany({
          // A repository whose access was revoked in the meantime stays revoked.
          where: { id: repositoryId, status: { in: ['indexing', 'pending', 'ready', 'failed'] } },
          data: { status: 'ready' },
        });
        await tx.repository.update({
          where: { id: repositoryId },
          data: { indexedCommitSha: headCommitSha, lastIndexedAt: now, fileCount: indexable },
        });
        await recordActivity(tx, {
          repositoryId,
          type: 'index.completed',
          data: { runId, headCommitSha, filesTotal: states.length, filesChanged: changed },
        });
        return { changed, indexable };
      },
      { maxWait: 10_000, timeout: 5 * 60 * 1000 },
    );
  }

  return {
    async run(runId, { finalAttempt }) {
      const run = await db.indexRun.findUnique({
        where: { id: runId },
        include: { repository: true },
      });
      if (run === null || (run.status !== 'queued' && run.status !== 'running')) {
        logger.info({ runId }, 'index run is no longer active; nothing to do');
        return;
      }
      const { repository } = run;
      const log = logger.child({ runId, repositoryId: repository.id });
      let directory: string | null = null;

      try {
        // Also the entry point of a retry: everything starts again from a clean state.
        const begun = await db.indexRun.updateMany({
          where: { id: runId, status: { in: ['queued', 'running'] } },
          data: {
            status: 'running',
            stage: 'fetching',
            startedAt: run.startedAt ?? new Date(),
            filesTotal: 0,
            filesProcessed: 0,
            filesChanged: 0,
          },
        });
        if (begun.count === 0) {
          throw new RunGoneError();
        }
        await db.repository.updateMany({
          where: { id: repository.id, status: { in: ['pending', 'ready', 'failed'] } },
          data: { status: 'indexing' },
        });
        log.info('index run started');

        const source = await github.getRepositorySource({
          userId: repository.userId,
          installationId: repository.installationId,
          owner: repository.owner,
          name: repository.name,
        });

        // Everything after this uses the commit, not the branch, so a push while the run
        // is under way cannot produce a mixture of two versions.
        const headCommitSha = await source.getBranchHead(repository.trackedBranch);
        if (headCommitSha === null) {
          throw new RunFailure('BRANCH_NOT_FOUND');
        }
        await updateRun(runId, { headCommitSha });

        directory = await mkdtemp(path.join(tempRoot, TEMP_DIRECTORY_PREFIX));
        const progress = createProgressReporter(runId);

        const archive = await source.openArchive(headCommitSha);
        const snapshot = await extractArchive(
          Readable.fromWeb(archive),
          directory,
          limits,
          (seen) => {
            progress.report(seen);
          },
        );
        await progress.settle();

        await updateRun(runId, {
          stage: 'filtering',
          filesTotal: snapshot.length,
          filesProcessed: 0,
        });
        const states = await filterSnapshot(snapshot, (done) => {
          progress.report(done);
        });
        await progress.settle();

        await updateRun(runId, { stage: 'finalizing', filesProcessed: states.length });
        const { changed, indexable } = await persist(runId, repository.id, headCommitSha, states);

        log.info(
          { files: states.length, indexable, changed, headCommitSha },
          'index run completed',
        );
      } catch (error) {
        if (error instanceof RunGoneError) {
          log.info('index run was ended or its repository disconnected; abandoning it');
          return;
        }

        const { code, retryable, known } = classify(error);
        if (!known) {
          // An unexpected error is a bug: keep the details for whoever reads the log.
          log.error({ err: error }, 'index run attempt failed unexpectedly');
        }
        if (retryable && !finalAttempt) {
          log.warn({ errorCode: code }, 'index run attempt failed; it will be retried');
          throw new RetryableRunError(code);
        }

        const message = error instanceof ArchiveRejectedError ? error.message : undefined;
        await failRun(db, runId, code, message);
        log.warn({ errorCode: code }, 'index run failed');
      } finally {
        if (directory !== null) {
          await rm(directory, { recursive: true, force: true }).catch((error: unknown) => {
            log.warn(
              { reason: error instanceof Error ? error.message : 'unknown' },
              'could not remove the snapshot directory',
            );
          });
        }
      }
    },
  };
}
