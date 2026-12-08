import {
  REVOKED_REPOSITORY_GRACE_DAYS,
  type IndexRun,
  type IndexStage,
  type Repository,
  type RunStatus,
} from '@codeatlas/shared';

export const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export const RUN_STATUS_CLASSES: Record<RunStatus, string> = {
  queued: 'border-slate-600 text-slate-300',
  running: 'border-sky-700 text-sky-300',
  completed: 'border-emerald-700 text-emerald-300',
  failed: 'border-red-700 text-red-300',
  cancelled: 'border-slate-600 text-slate-400',
};

const STAGE_LABELS: Record<IndexStage, string> = {
  fetching: 'Downloading the repository',
  filtering: 'Checking files',
  parsing: 'Reading code',
  graph: 'Linking symbols',
  embedding: 'Embedding code for search',
  finalizing: 'Saving',
};

const TRIGGER_LABELS: Record<IndexRun['trigger'], string> = {
  initial: 'When connected',
  manual: 'Started by you',
  webhook: 'After a push',
  // The hourly check, or a commit that arrived while another run was busy.
  reconcile: 'Newer commit found',
};

const TYPE_LABELS: Record<IndexRun['type'], string> = {
  full: 'Full index',
  incremental: 'Sync',
};

/** What a run read: the whole snapshot, or only the files that changed. */
export function runTypeLabel(type: IndexRun['type']): string {
  return TYPE_LABELS[type];
}

/** Why a file was left out, in words. Reasons this version does not know are shown as they are. */
const SKIP_REASON_LABELS: Record<string, string> = {
  excluded_directory: 'In a dependency or build directory',
  secret_file: 'May contain secrets',
  lockfile: 'Lockfile',
  generated: 'Generated file',
  binary: 'Binary file',
  too_large: 'Too large',
  minified: 'Minified code',
  symlink: 'Symbolic link',
};

export function triggerLabel(trigger: IndexRun['trigger']): string {
  return TRIGGER_LABELS[trigger];
}

export function skipReasonLabel(reason: string): string {
  return SKIP_REASON_LABELS[reason] ?? reason;
}

/** One line saying what an active run is doing right now. */
export function progressText(run: IndexRun): string {
  if (run.status === 'queued' || run.stage === null) {
    return 'Waiting for a worker to pick it up…';
  }
  const label = STAGE_LABELS[run.stage];
  if (run.stage === 'embedding') {
    const counted =
      run.chunksTotal > 0
        ? `${label} · ${run.chunksEmbedded.toLocaleString()} of ${run.chunksTotal.toLocaleString()} chunks`
        : `${label}…`;
    return run.waitingUntil === null
      ? counted
      : `${counted} · waiting for the AI quota until ${formatDateTime(run.waitingUntil)}`;
  }
  if (run.stage === 'fetching') {
    return run.filesProcessed > 0
      ? `${label} · ${run.filesProcessed.toLocaleString()} files so far`
      : `${label}…`;
  }
  if (run.filesTotal > 0) {
    return `${label} · ${run.filesProcessed.toLocaleString()} of ${run.filesTotal.toLocaleString()} files`;
  }
  return `${label}…`;
}

/** How long a run took, or has been taking, e.g. `42 s` or `3 min 5 s`. */
export function durationText(run: IndexRun, now: number = Date.now()): string | null {
  if (run.startedAt === null) {
    return null;
  }
  const end = run.finishedAt === null ? now : Date.parse(run.finishedAt);
  const seconds = Math.max(0, Math.round((end - Date.parse(run.startedAt)) / 1000));
  if (seconds < 60) {
    return `${String(seconds)} s`;
  }
  return `${String(Math.floor(seconds / 60))} min ${String(seconds % 60)} s`;
}

const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

export function formatDateTime(iso: string): string {
  return dateTimeFormat.format(new Date(iso));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * From when a repository whose access was lost at `accessRevokedAt` may have its index and
 * chats deleted (the daily purge does it at its next pass after that).
 */
export function purgeAfter(accessRevokedAt: string): string {
  return new Date(
    new Date(accessRevokedAt).getTime() + REVOKED_REPOSITORY_GRACE_DAYS * DAY_MS,
  ).toISOString();
}

/** What the owner is told about the data of a repository whose access was lost. */
export function revokedDataText(repository: Repository, now: number = Date.now()): string | null {
  if (repository.accessRevokedAt === null) {
    return null;
  }
  const after = purgeAfter(repository.accessRevokedAt);
  if (new Date(after).getTime() <= now && repository.indexedCommitSha === null) {
    return 'Its index and chats have been deleted; checking access again indexes it anew.';
  }
  return `Its index and chats will be deleted after ${formatDateTime(after)} unless access is restored.`;
}
