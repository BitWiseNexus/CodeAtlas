import {
  isActiveRun,
  type IndexRun,
  type IndexRunDetail,
  type Repository,
} from '@codeatlas/shared';
import { ErrorMessage } from '../../components/ErrorMessage';
import {
  durationText,
  formatDateTime,
  progressText,
  revokedDataText,
  RUN_STATUS_CLASSES,
  RUN_STATUS_LABELS,
  runTypeLabel,
  skipReasonLabel,
} from './labels';
import { useStartIndexRun } from './queries';

const BUTTON_CLASS =
  'rounded-md bg-slate-100 px-4 py-2 text-sm font-medium text-slate-900 hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 disabled:cursor-not-allowed disabled:opacity-50';
const SECONDARY_BUTTON_CLASS =
  'rounded-md border border-slate-600 px-4 py-2 text-sm font-medium text-slate-100 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 disabled:cursor-not-allowed disabled:opacity-50';

interface IndexStatusPanelProps {
  repository: Repository;
  /** The latest run with its file summary, once loaded; the panel works without it. */
  detail: IndexRunDetail | undefined;
}

function startLabel(repository: Repository, run: IndexRun | null): string {
  if (repository.status === 'access_revoked') {
    return 'Check access again';
  }
  if (run?.status === 'failed') {
    return 'Try again';
  }
  return repository.indexedCommitSha === null ? 'Index now' : 'Re-index';
}

/** A bar that fills when the total is known and pulses while it is not. */
function ProgressBar({ run }: { run: IndexRun }) {
  // While embedding, the files are all done: what is counted is chunks.
  const [done, total] =
    run.stage === 'embedding'
      ? [run.chunksEmbedded, run.chunksTotal]
      : [run.filesProcessed, run.filesTotal];
  const known = run.stage !== 'fetching' && run.stage !== null && total > 0;
  const percent = known ? Math.min(100, Math.round((done / total) * 100)) : 0;

  return (
    <div
      role="progressbar"
      aria-label="Indexing progress"
      {...(known ? { 'aria-valuenow': percent, 'aria-valuemin': 0, 'aria-valuemax': 100 } : {})}
      className="h-2 overflow-hidden rounded-full bg-slate-800"
    >
      <div
        className={`h-full rounded-full bg-sky-500 ${known ? 'transition-[width] duration-500' : 'w-1/3 animate-pulse'}`}
        style={known ? { width: `${String(percent)}%` } : undefined}
      />
    </div>
  );
}

function FileSummary({ detail }: { detail: IndexRunDetail }) {
  const skippedTotal = detail.files.skipped.reduce((sum, item) => sum + item.count, 0);

  return (
    <div className="mt-4 grid gap-4 sm:grid-cols-2">
      <dl className="space-y-1 text-sm">
        <div className="flex justify-between gap-4">
          <dt className="text-slate-400">Files to index</dt>
          <dd className="font-medium text-slate-100">{detail.files.indexable.toLocaleString()}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-slate-400">Files left out</dt>
          <dd className="font-medium text-slate-100">{skippedTotal.toLocaleString()}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-slate-400">Changed since the last index</dt>
          <dd className="font-medium text-slate-100">{detail.filesChanged.toLocaleString()}</dd>
        </div>
      </dl>

      {detail.files.skipped.length > 0 ? (
        <div>
          <h3 className="text-sm text-slate-400">Why files were left out</h3>
          <ul aria-label="Reasons files were left out" className="mt-1 space-y-1 text-sm">
            {detail.files.skipped.map((item) => (
              <li key={item.reason} className="flex justify-between gap-4">
                <span className="text-slate-200">{skipReasonLabel(item.reason)}</span>
                <span className="text-slate-400">{item.count.toLocaleString()}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The state of a repository's index: what the latest run is doing or how it ended, what it
 * found, and the button that starts another.
 */
export function IndexStatusPanel({ repository, detail }: IndexStatusPanelProps) {
  const start = useStartIndexRun(repository.id);
  // The summary request and the repository request finish at different moments; whichever
  // has seen the run further along is shown.
  const latest = repository.latestRun;
  const settled =
    detail !== undefined && latest !== null && detail.id === latest.id && !isActiveRun(detail)
      ? detail
      : undefined;
  const run: IndexRun | null = settled ?? latest;
  const active = run !== null && isActiveRun(run);
  const revoked = repository.status === 'access_revoked';
  // Only an index can be brought up to date; without one, or to restore access, the
  // single button does the whole job.
  const canSync = repository.indexedCommitSha !== null && !revoked;
  const duration = run === null ? null : durationText(run);

  return (
    <section
      aria-labelledby="index-status-heading"
      className="rounded-lg border border-slate-800 bg-slate-900/50 p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2
            id="index-status-heading"
            className="flex flex-wrap items-center gap-2 text-lg font-medium"
          >
            Index
            {run !== null ? (
              <span
                className={`rounded-full border px-2 py-0.5 text-xs font-normal ${RUN_STATUS_CLASSES[run.status]}`}
              >
                {RUN_STATUS_LABELS[run.status]}
              </span>
            ) : null}
          </h2>
          {run === null ? (
            <p className="mt-1 text-sm text-slate-400">This repository has not been indexed yet.</p>
          ) : (
            <p className="mt-1 text-sm text-slate-400">
              {runTypeLabel(run.type)}
              {' · '}
              {run.headCommitSha !== null ? (
                <>
                  Commit{' '}
                  <code className="font-mono text-slate-300">{run.headCommitSha.slice(0, 7)}</code>
                  {' · '}
                </>
              ) : null}
              {run.finishedAt !== null ? (
                <>
                  Finished <time dateTime={run.finishedAt}>{formatDateTime(run.finishedAt)}</time>
                </>
              ) : (
                <>
                  Started{' '}
                  <time dateTime={run.startedAt ?? run.createdAt}>
                    {formatDateTime(run.startedAt ?? run.createdAt)}
                  </time>
                </>
              )}
              {duration !== null && run.finishedAt !== null ? ` · took ${duration}` : ''}
            </p>
          )}
        </div>

        <div className="flex flex-wrap gap-2">
          {canSync ? (
            <button
              type="button"
              onClick={() => {
                start.mutate('incremental');
              }}
              disabled={active || start.isPending}
              title="Reads only the files that changed on GitHub since the last index"
              className={BUTTON_CLASS}
            >
              {start.isPending && start.variables === 'incremental' ? 'Starting…' : 'Sync now'}
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => {
              start.mutate('full');
            }}
            disabled={active || start.isPending}
            {...(canSync ? { title: 'Downloads and checks the whole repository again' } : {})}
            className={canSync ? SECONDARY_BUTTON_CLASS : BUTTON_CLASS}
          >
            {start.isPending && start.variables === 'full'
              ? 'Starting…'
              : startLabel(repository, run)}
          </button>
        </div>
      </div>

      {canSync ? (
        <p className="mt-2 text-xs text-slate-500">
          {repository.lastPushAt !== null ? (
            <>
              Last push to {repository.trackedBranch} received{' '}
              <time dateTime={repository.lastPushAt}>{formatDateTime(repository.lastPushAt)}</time>.
              Each push starts a sync; CodeAtlas also checks GitHub every hour.
            </>
          ) : (
            <>
              No push to {repository.trackedBranch} received from GitHub yet. CodeAtlas checks
              GitHub every hour for new commits.
            </>
          )}
        </p>
      ) : null}

      {revoked ? (
        <p className="mt-4 rounded-md border border-amber-800 bg-amber-950/40 px-3 py-2 text-sm text-amber-100">
          GitHub no longer lets CodeAtlas read this repository. Restore access on GitHub, then check
          again. {revokedDataText(repository)}
        </p>
      ) : null}

      {active ? (
        <div className="mt-4">
          <ProgressBar run={run} />
          <p role="status" className="mt-2 text-sm text-slate-300">
            {progressText(run)}
          </p>
          {run.stage === 'embedding' ? (
            <p className="mt-1 text-xs text-slate-500">
              The code can already be browsed and searched by words. Search by meaning covers what
              has been embedded so far.
            </p>
          ) : null}
        </div>
      ) : null}

      {run !== null && run.status === 'failed' ? (
        <div
          role="alert"
          className="mt-4 rounded-md border border-red-800 bg-red-950 px-3 py-2 text-sm text-red-200"
        >
          <p className="font-medium text-red-100">Indexing failed</p>
          <p>{run.errorMessage ?? 'The run did not finish.'}</p>
          {run.errorCode !== null ? (
            <p className="mt-1 text-xs text-red-300/80">
              Code: <code className="font-mono">{run.errorCode}</code>
            </p>
          ) : null}
        </div>
      ) : null}

      {start.isError ? (
        <div className="mt-4">
          <ErrorMessage title="Could not start indexing" error={start.error} />
        </div>
      ) : null}

      {settled !== undefined && settled.status === 'completed' ? (
        <FileSummary detail={settled} />
      ) : null}
    </section>
  );
}
