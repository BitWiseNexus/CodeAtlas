import type { IndexRun, IndexRunErrorCode } from '@codeatlas/shared';
import type { IndexRun as IndexRunRecord } from '../../generated/prisma/client.js';
import { recordActivity } from '../../lib/activity.js';
import type { Db } from '../../lib/db.js';

export type { IndexRunRecord };

/**
 * What the user is told for each way a run can fail. Fixed texts: nothing from GitHub or
 * from an exception is ever shown, so a failure cannot leak a path, a token or a stack.
 */
export const RUN_ERROR_MESSAGES: Readonly<Record<IndexRunErrorCode, string>> = {
  REPO_TOO_LARGE: 'The repository is larger than CodeAtlas is configured to index.',
  REPOSITORY_NOT_ACCESSIBLE:
    'GitHub did not let CodeAtlas read this repository. Check that the GitHub App is still installed on it and that you still have access.',
  BRANCH_NOT_FOUND: 'The tracked branch does not exist in the repository.',
  UNSAFE_ARCHIVE: 'The snapshot GitHub returned could not be read safely.',
  GITHUB_UNAVAILABLE: 'GitHub could not be reached. Try again in a few minutes.',
  QUEUE_UNAVAILABLE: 'The background worker could not be reached. Try again in a moment.',
  INTERRUPTED: 'The run was interrupted before it finished. Start it again.',
  INTERNAL_ERROR: 'An unexpected error occurred while indexing.',
};

export function toRunResponse(record: IndexRunRecord): IndexRun {
  return {
    id: record.id,
    type: record.type,
    trigger: record.trigger,
    status: record.status,
    stage: record.stage,
    headCommitSha: record.headCommitSha,
    filesTotal: record.filesTotal,
    filesProcessed: record.filesProcessed,
    filesChanged: record.filesChanged,
    errorCode: record.errorCode,
    errorMessage: record.errorMessage,
    createdAt: record.createdAt.toISOString(),
    startedAt: record.startedAt?.toISOString() ?? null,
    finishedAt: record.finishedAt?.toISOString() ?? null,
  };
}

/**
 * Ends a run as failed, if it is still active, and puts its repository back into a state
 * that says the truth: `ready` when an earlier index is still in place, `failed` when
 * there is none. Returns whether anything changed; `false` means the run had already
 * finished or was deleted with its repository.
 */
export async function failRun(
  db: Db,
  runId: string,
  code: IndexRunErrorCode,
  message: string = RUN_ERROR_MESSAGES[code],
): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const run = await tx.indexRun.findUnique({
      where: { id: runId },
      select: { repositoryId: true },
    });
    if (run === null) {
      return false;
    }
    const ended = await tx.indexRun.updateMany({
      where: { id: runId, status: { in: ['queued', 'running'] } },
      data: {
        status: 'failed',
        stage: null,
        errorCode: code,
        errorMessage: message,
        finishedAt: new Date(),
      },
    });
    if (ended.count === 0) {
      return false;
    }

    // Only a repository this run had put into `indexing` (or that was never indexed) is
    // touched; a revoked repository stays revoked.
    await tx.repository.updateMany({
      where: { id: run.repositoryId, status: 'indexing', indexedCommitSha: { not: null } },
      data: { status: 'ready' },
    });
    await tx.repository.updateMany({
      where: {
        id: run.repositoryId,
        status: { in: ['indexing', 'pending'] },
        indexedCommitSha: null,
      },
      data: { status: 'failed' },
    });
    await recordActivity(tx, {
      repositoryId: run.repositoryId,
      type: 'index.failed',
      data: { runId, errorCode: code },
    });
    return true;
  });
}
