import { z } from 'zod';

export const runStatusSchema = z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']);
export type RunStatus = z.infer<typeof runStatusSchema>;

/**
 * What an index run is doing right now. `embedding` comes last, after `finalizing` has
 * stored the index: the repository can be browsed while its chunks are being embedded.
 */
export const indexStageSchema = z.enum([
  'fetching',
  'filtering',
  'parsing',
  'graph',
  'embedding',
  'finalizing',
]);
export type IndexStage = z.infer<typeof indexStageSchema>;

export const indexRunTypeSchema = z.enum(['full', 'incremental']);
export type IndexRunType = z.infer<typeof indexRunTypeSchema>;

export const indexRunTriggerSchema = z.enum(['initial', 'manual', 'webhook', 'reconcile']);
export type IndexRunTrigger = z.infer<typeof indexRunTriggerSchema>;

/**
 * Why a run failed, as a stable code the web app can explain. The accompanying message is
 * written by CodeAtlas, never copied from GitHub or from an exception.
 */
export const indexRunErrorCodeSchema = z.enum([
  /** More files or more data than the configured limits allow. */
  'REPO_TOO_LARGE',
  /** GitHub no longer lets CodeAtlas read the repository. */
  'REPOSITORY_NOT_ACCESSIBLE',
  /** The tracked branch does not exist (any more). */
  'BRANCH_NOT_FOUND',
  /** The downloaded snapshot was malformed or contained something unsafe. */
  'UNSAFE_ARCHIVE',
  'GITHUB_UNAVAILABLE',
  /** The job could not be handed to the background worker. */
  'QUEUE_UNAVAILABLE',
  /** The worker stopped while the run was in progress. */
  'INTERRUPTED',
  /** The AI service refused or could not be reached while the chunks were being embedded. */
  'AI_UNAVAILABLE',
  'INTERNAL_ERROR',
]);
export type IndexRunErrorCode = z.infer<typeof indexRunErrorCodeSchema>;

/** Why a file is listed but not indexed. */
export const skipReasonSchema = z.enum([
  /** Inside a dependency, build-output or tooling directory. */
  'excluded_directory',
  /** A file that typically holds credentials. Its content is never stored. */
  'secret_file',
  'lockfile',
  'generated',
  'binary',
  'too_large',
  'minified',
  'symlink',
]);
export type SkipReason = z.infer<typeof skipReasonSchema>;

export const indexRunSchema = z.object({
  id: z.uuid(),
  type: indexRunTypeSchema,
  trigger: indexRunTriggerSchema,
  status: runStatusSchema,
  stage: indexStageSchema.nullable(),
  /** The commit this run indexes; known once the run has asked GitHub. */
  headCommitSha: z.string().nullable(),
  /** Files found in the snapshot. Zero until the snapshot has been unpacked. */
  filesTotal: z.number().int().nonnegative(),
  filesProcessed: z.number().int().nonnegative(),
  /** Files added, changed or removed compared with the previous index. */
  filesChanged: z.number().int().nonnegative(),
  /** Chunks this run has to embed, and how many of them it has. Zero when it embeds nothing. */
  chunksTotal: z.number().int().nonnegative(),
  chunksEmbedded: z.number().int().nonnegative(),
  /** Set while embedding waits for the AI quota: when it goes on. */
  waitingUntil: z.iso.datetime().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.iso.datetime(),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
});
export type IndexRun = z.infer<typeof indexRunSchema>;

/** A run together with what became of the files it saw. */
export const indexRunDetailSchema = indexRunSchema.extend({
  files: z.object({
    /** Files accepted for indexing. */
    indexable: z.number().int().nonnegative(),
    /** Files listed but left out, by reason, most frequent first. */
    skipped: z.array(z.object({ reason: z.string(), count: z.number().int().nonnegative() })),
  }),
});
export type IndexRunDetail = z.infer<typeof indexRunDetailSchema>;

export const indexRunResponseSchema = z.object({ data: indexRunSchema });
export type IndexRunResponse = z.infer<typeof indexRunResponseSchema>;

export const indexRunDetailResponseSchema = z.object({ data: indexRunDetailSchema });
export type IndexRunDetailResponse = z.infer<typeof indexRunDetailResponseSchema>;

export const indexRunsQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  /** The `nextCursor` of the previous page. */
  cursor: z.uuid().optional(),
});
export type IndexRunsQuery = z.infer<typeof indexRunsQuerySchema>;

export const indexRunsResponseSchema = z.object({
  data: z.array(indexRunSchema),
  meta: z.object({ nextCursor: z.uuid().nullable() }),
});
export type IndexRunsResponse = z.infer<typeof indexRunsResponseSchema>;

/**
 * `full` downloads the whole snapshot ("Re-index"); `incremental` reads only the files that
 * changed since the last index ("Sync now"), and downloads the whole snapshot when that is
 * not possible or not cheaper.
 */
export const startIndexRunBodySchema = z.strictObject({
  mode: indexRunTypeSchema.default('full'),
});
export type StartIndexRunBody = z.infer<typeof startIndexRunBodySchema>;

/** True while a run still has work ahead of it, which is when the web app keeps polling. */
export function isActiveRun(run: Pick<IndexRun, 'status'> | null | undefined): boolean {
  return run?.status === 'queued' || run?.status === 'running';
}
