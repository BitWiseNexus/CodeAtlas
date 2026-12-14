import { Link, useParams } from 'react-router';
import { ErrorMessage } from '../components/ErrorMessage';
import { IndexStatusPanel } from '../features/indexing/IndexStatusPanel';
import {
  isBeingIndexed,
  runPollInterval,
  useIndexRun,
  useIndexRuns,
  useRepository,
} from '../features/indexing/queries';
import { RunHistory } from '../features/indexing/RunHistory';
import { ApiClientError } from '../lib/api/client';

const BACK_LINK_CLASS =
  'text-sm text-sky-400 underline-offset-4 hover:text-sky-300 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400';

function BackLink() {
  return (
    <Link to="/repos" className={BACK_LINK_CLASS}>
      ← All repositories
    </Link>
  );
}

/** One connected repository: what it is and the state of its index. */
export function RepositoryPage() {
  const { repositoryId = '' } = useParams();
  const repository = useRepository(repositoryId);

  const data = repository.data;
  const readable = data !== undefined && data.status !== 'access_revoked';
  const watch = data !== undefined && isBeingIndexed(data);
  const intervalMs = runPollInterval(data?.latestRun);
  const runs = useIndexRuns(repositoryId, { enabled: readable, watch, intervalMs });
  const detail = useIndexRun(repositoryId, data?.latestRun?.id ?? null, {
    enabled: readable,
    watch,
    intervalMs,
  });

  if (repository.isPending) {
    return (
      <p role="status" className="text-sm text-slate-400">
        Loading repository…
      </p>
    );
  }

  if (repository.isError) {
    const missing =
      repository.error instanceof ApiClientError &&
      (repository.error.code === 'NOT_FOUND' || repository.error.code === 'VALIDATION_ERROR');
    return (
      <div className="space-y-4">
        <BackLink />
        {missing ? (
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">Repository not found</h1>
            <p className="mt-1 text-sm text-slate-400">
              It may have been disconnected, or it is not one of yours.
            </p>
          </div>
        ) : (
          <ErrorMessage
            title="Could not load this repository"
            error={repository.error}
            onRetry={() => void repository.refetch()}
          />
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <BackLink />
        <h1 className="mt-3 flex flex-wrap items-center gap-2 text-2xl font-semibold tracking-tight">
          {repository.data.fullName}
          <span className="rounded-full border border-slate-600 px-2 py-0.5 text-xs font-normal text-slate-300">
            {repository.data.isPrivate ? 'Private' : 'Public'}
          </span>
        </h1>
        {repository.data.description ? (
          <p className="mt-1 text-sm text-slate-400">{repository.data.description}</p>
        ) : null}
        <p className="mt-2 text-xs text-slate-500">
          Branch <span className="font-mono text-slate-300">{repository.data.trackedBranch}</span>
          {repository.data.primaryLanguage ? ` · ${repository.data.primaryLanguage}` : ''}
          {repository.data.htmlUrl ? (
            <>
              {' · '}
              <a
                href={repository.data.htmlUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-sky-400 underline-offset-4 hover:underline"
              >
                View on GitHub
              </a>
            </>
          ) : null}
        </p>
      </div>

      <IndexStatusPanel repository={repository.data} detail={detail.data} />

      {readable && repository.data.indexedCommitSha !== null ? (
        <section
          aria-labelledby="code-heading"
          className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-slate-800 bg-slate-900/50 p-5"
        >
          <div>
            <h2 id="code-heading" className="text-lg font-medium">
              Code
            </h2>
            <p className="mt-1 text-sm text-slate-400">
              {repository.data.fileCount.toLocaleString()} files ·{' '}
              {repository.data.symbolCount.toLocaleString()} symbols ·{' '}
              {repository.data.chunkCount.toLocaleString()} chunks
            </p>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link
              to={`/repos/${repository.data.id}/chat`}
              className="rounded-md border border-slate-600 px-4 py-2 text-sm font-medium text-slate-100 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
            >
              Ask
            </Link>
            <Link
              to={`/repos/${repository.data.id}/search`}
              className="rounded-md border border-slate-600 px-4 py-2 text-sm font-medium text-slate-100 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
            >
              Search
            </Link>
            <Link
              to={`/repos/${repository.data.id}/architecture`}
              className="rounded-md border border-slate-600 px-4 py-2 text-sm font-medium text-slate-100 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
            >
              Architecture
            </Link>
            <Link
              to={`/repos/${repository.data.id}/impact`}
              className="rounded-md border border-slate-600 px-4 py-2 text-sm font-medium text-slate-100 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
            >
              Impact
            </Link>
            <Link
              to={`/repos/${repository.data.id}/files`}
              className="rounded-md border border-slate-600 px-4 py-2 text-sm font-medium text-slate-100 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
            >
              Browse files
            </Link>
          </div>
        </section>
      ) : null}

      {readable ? (
        <section aria-labelledby="run-history-heading">
          <h2 id="run-history-heading" className="mb-3 text-lg font-medium">
            Recent runs
          </h2>
          {runs.isPending ? (
            <p role="status" className="text-sm text-slate-400">
              Loading runs…
            </p>
          ) : null}
          {runs.isError ? (
            <ErrorMessage
              title="Could not load the run history"
              error={runs.error}
              onRetry={() => void runs.refetch()}
            />
          ) : null}
          {runs.data ? <RunHistory runs={runs.data} /> : null}
        </section>
      ) : null}
    </div>
  );
}
