import {
  analysisScopeSchema,
  type AnalysisErrorCode,
  type AnalysisRun,
  type AnalysisScope,
} from '@codeatlas/shared';
import type { AnalysisRun as AnalysisRunRecord } from '../../generated/prisma/client.js';
import type { AnalysisQueue } from '../../jobs/queues.js';
import { recordActivity } from '../../lib/activity.js';
import type { Db } from '../../lib/db.js';
import type { Logger } from '../../lib/logger.js';

export type { AnalysisRunRecord };

/** Finished runs kept per repository; older ones are deleted when a new run starts. */
export const ANALYSIS_RUNS_KEPT_PER_REPOSITORY = 50;

/**
 * What the user is told for each way a run can fail. Fixed texts: nothing from the AI
 * service or from an exception is ever shown.
 */
export const ANALYSIS_ERROR_MESSAGES: Readonly<Record<AnalysisErrorCode, string>> = {
  REPOSITORY_NOT_READY: 'The repository has no index to analyse. Index it first.',
  QUEUE_UNAVAILABLE: 'The background worker could not be reached. Try again in a moment.',
  INTERRUPTED: 'The analysis was interrupted before it finished. Start it again.',
  INTERNAL_ERROR: 'An unexpected error occurred during the analysis.',
};

/** The run's scope as stored: `null` for the whole repository. */
export function scopeOf(record: Pick<AnalysisRunRecord, 'scope'>): AnalysisScope | null {
  const parsed = analysisScopeSchema.safeParse(record.scope);
  return parsed.success ? { pathPrefix: parsed.data.pathPrefix } : null;
}

export function toAnalysisRunResponse(
  record: AnalysisRunRecord,
  artifactId: string | null = null,
): AnalysisRun {
  return {
    id: record.id,
    type: record.type,
    scope: scopeOf(record),
    status: record.status,
    progressDone: record.progressDone,
    progressTotal: record.progressTotal,
    commitSha: record.commitSha,
    errorCode: record.errorCode,
    errorMessage: record.errorMessage,
    artifactId,
    createdAt: record.createdAt.toISOString(),
    startedAt: record.startedAt?.toISOString() ?? null,
    finishedAt: record.finishedAt?.toISOString() ?? null,
  };
}

/**
 * Ends a run as failed, if it is still active, and records it in the activity feed.
 * Returns whether anything changed: `false` means it had already ended or was deleted.
 */
export async function failAnalysisRun(
  db: Db,
  runId: string,
  code: AnalysisErrorCode,
): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const ended = await tx.analysisRun.updateManyAndReturn({
      where: { id: runId, status: { in: ['queued', 'running'] } },
      data: {
        status: 'failed',
        errorCode: code,
        errorMessage: ANALYSIS_ERROR_MESSAGES[code],
        finishedAt: new Date(),
      },
    });
    const run = ended[0];
    if (run === undefined) {
      return false;
    }
    await recordActivity(tx, {
      repositoryId: run.repositoryId,
      userId: run.requestedBy,
      type: 'analysis.failed',
      data: { runId, analysisType: run.type, errorCode: code },
    });
    return true;
  });
}

/**
 * Ends, as `INTERRUPTED`, the analysis runs the database shows as active although no job
 * for them is left: lost queue data, or a worker killed at the wrong moment. Runs that
 * still have a job are left to the queue. Returns how many were ended.
 */
export async function recoverInterruptedAnalyses(deps: {
  db: Db;
  queue: Pick<AnalysisQueue, 'isPending'>;
  logger: Logger;
}): Promise<number> {
  const { db, queue, logger } = deps;
  const active = await db.analysisRun.findMany({
    where: { status: { in: ['queued', 'running'] } },
    select: { id: true },
  });
  let ended = 0;
  for (const run of active) {
    if (await queue.isPending(run.id)) {
      continue;
    }
    if (await failAnalysisRun(db, run.id, 'INTERRUPTED')) {
      ended += 1;
      logger.warn({ runId: run.id }, 'ended an analysis run that was interrupted');
    }
  }
  return ended;
}
