import { readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { EmbeddingQueue, IndexQueue } from '../../jobs/queues.js';
import type { Db } from '../../lib/db.js';
import type { Logger } from '../../lib/logger.js';
import { TEMP_DIRECTORY_PREFIX } from './orchestrator.js';
import { failRun } from './runs.js';

/** A snapshot directory older than this cannot belong to a run still in progress. */
const STALE_DIRECTORY_AGE_MS = 6 * 60 * 60 * 1000;

/**
 * Ends runs the database still shows as active although no job for them exists any more,
 * which happens when the queue's data was lost or a job ran out of attempts while the
 * worker was being killed. Runs that still have a job are left to the queue, which hands
 * the job of a dead worker to a live one by itself.
 *
 * A run that was being embedded is not ended: its index is stored, and the embedding job
 * works from what the database says is missing, so the job is simply handed over again.
 *
 * Returns how many runs were ended.
 */
export async function recoverInterruptedRuns(deps: {
  db: Db;
  queue: Pick<IndexQueue, 'isPending'>;
  embeddingQueue?: Pick<EmbeddingQueue, 'isPending' | 'enqueue'>;
  logger: Logger;
}): Promise<number> {
  const { db, queue, embeddingQueue, logger } = deps;
  const active = await db.indexRun.findMany({
    where: { status: { in: ['queued', 'running'] } },
    select: { id: true, repositoryId: true, status: true, stage: true },
  });

  let ended = 0;
  for (const run of active) {
    if (await queue.isPending(run.id)) {
      continue;
    }
    if (run.status === 'running' && run.stage === 'embedding' && embeddingQueue !== undefined) {
      if (!(await embeddingQueue.isPending(run.id))) {
        await embeddingQueue.enqueue({ runId: run.id, repositoryId: run.repositoryId });
        logger.warn({ runId: run.id }, 'handed an interrupted embedding run over again');
      }
      continue;
    }
    if (await failRun(db, run.id, 'INTERRUPTED')) {
      ended += 1;
      logger.warn({ runId: run.id }, 'ended an index run that was interrupted');
    }
  }
  return ended;
}

/**
 * Removes snapshot directories left behind by a worker that was killed before it could
 * clean up. Only directories with CodeAtlas's own prefix, and only old ones, so a run in
 * progress in another worker process is never touched. Returns how many were removed.
 */
export async function sweepStaleSnapshots(
  logger: Logger,
  tempRoot: string = os.tmpdir(),
  olderThanMs: number = STALE_DIRECTORY_AGE_MS,
): Promise<number> {
  let names: string[];
  try {
    names = await readdir(tempRoot);
  } catch {
    return 0;
  }

  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(TEMP_DIRECTORY_PREFIX)) {
      continue;
    }
    const directory = path.join(tempRoot, name);
    try {
      const info = await stat(directory);
      if (info.isDirectory() && Date.now() - info.mtimeMs > olderThanMs) {
        await rm(directory, { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      // Removed by someone else in the meantime, or not ours to remove.
    }
  }
  if (removed > 0) {
    logger.info({ removed }, 'removed stale snapshot directories');
  }
  return removed;
}
