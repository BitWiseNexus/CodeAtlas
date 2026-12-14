import { isActiveRun, type AnalysisRun, type Repository } from '@codeatlas/shared';
import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { ErrorMessage } from '../components/ErrorMessage';
import { Mermaid } from '../components/Mermaid';
import { DiagramDetails } from '../features/architecture/DiagramDetails';
import {
  architecturePath,
  breadcrumbs,
  diagramSummary,
  directoryName,
  labellingCanBeRetried,
  labellingNote,
  liveView,
  readDirectory,
  runDirectory,
  storedView,
  type DiagramView,
} from '../features/architecture/labels';
import {
  useLatestArchitectureRun,
  useLiveShape,
  useStartArchitectureRun,
  useStoredDiagram,
} from '../features/architecture/queries';
import { useRepository } from '../features/indexing/queries';
import { AcknowledgeDialog } from '../features/repositories/AcknowledgeDialog';
import { ApiClientError } from '../lib/api/client';

const LINK_CLASS =
  'text-sm text-sky-400 underline-offset-4 hover:text-sky-300 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400';
const NOTICE_CLASS =
  'max-w-3xl rounded-md border border-amber-800 bg-amber-950/40 px-3 py-2 text-sm text-amber-100';
const INFO_CLASS =
  'max-w-3xl rounded-md border border-slate-700 bg-slate-900/60 px-3 py-2 text-sm text-slate-300';
const PRIMARY_BUTTON_CLASS =
  'rounded-md bg-slate-100 px-4 py-1.5 text-sm font-medium text-slate-900 hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 disabled:cursor-not-allowed disabled:opacity-50';
const NOTICE_BUTTON_CLASS =
  'mt-2 rounded-md border border-amber-700 px-3 py-1 text-amber-100 hover:bg-amber-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-400 disabled:cursor-not-allowed disabled:opacity-50';

function isMissing(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    (error.code === 'NOT_FOUND' || error.code === 'VALIDATION_ERROR')
  );
}

function needsAcknowledgement(repository: Repository): boolean {
  return repository.isPrivate && !repository.aiProcessingAcknowledged;
}

/** "Drawing the diagram… step 2 of 3", or that it waits for the worker. */
function runProgress(run: AnalysisRun): string {
  if (run.status === 'queued') {
    return 'Waiting to be drawn…';
  }
  return run.progressTotal > 0
    ? `Drawing the diagram… step ${Math.min(run.progressDone + 1, run.progressTotal)} of ${run.progressTotal}`
    : 'Drawing the diagram…';
}

/**
 * The architecture of a repository, or of one of its directories (`?path=`), as a diagram
 * of directories and the imports between them.
 *
 * A directory whose diagram was drawn by an analysis shows that stored diagram, with the
 * names, groups and account a model gave it. Any other directory is drawn at once from
 * the dependency graph, by path only, and offers to have the stored one made.
 */
export function ArchitecturePage() {
  const { repositoryId = '' } = useParams();
  const [searchParams] = useSearchParams();
  const directory = readDirectory(searchParams.get('path'));
  const pathPrefix = directory ?? '';

  const repository = useRepository(repositoryId);
  const [acknowledging, setAcknowledging] = useState(false);

  const data = repository.data;
  const drawable =
    data !== undefined &&
    data.status !== 'access_revoked' &&
    data.indexedCommitSha !== null &&
    directory !== null;

  const stored = useStoredDiagram(repositoryId, pathPrefix, drawable);
  // Drawn from the graph only when no stored diagram exists.
  const live = useLiveShape(repositoryId, pathPrefix, drawable && stored.data === null);
  const latestRun = useLatestArchitectureRun(repositoryId, drawable);
  const start = useStartArchitectureRun(repositoryId);

  if (repository.isPending) {
    return (
      <p role="status" className="text-sm text-slate-400">
        Loading repository…
      </p>
    );
  }

  if (repository.isError) {
    return (
      <div className="space-y-4">
        <Link to="/repos" className={LINK_CLASS}>
          ← All repositories
        </Link>
        {isMissing(repository.error) ? (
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

  const heading = (
    <div>
      <Link to={`/repos/${repositoryId}`} className={LINK_CLASS}>
        ← {repository.data.fullName}
      </Link>
      <h1 className="mt-3 text-2xl font-semibold tracking-tight">Architecture</h1>
    </div>
  );

  if (!drawable) {
    return (
      <div className="space-y-4">
        {heading}
        <p className={NOTICE_CLASS}>
          {repository.data.status === 'access_revoked'
            ? 'GitHub no longer lets CodeAtlas read this repository, so its architecture cannot be shown.'
            : repository.data.indexedCommitSha === null
              ? 'This repository has not been indexed yet. Its architecture can be drawn once its first index is done.'
              : 'This address does not name a directory of the repository.'}
        </p>
        {directory === null ? (
          <Link to={architecturePath(repositoryId, '')} className={LINK_CLASS}>
            Show the whole repository
          </Link>
        ) : null}
      </div>
    );
  }

  const run = latestRun.data ?? null;
  const activeRun = run !== null && isActiveRun(run) ? run : null;
  const drawingHere = activeRun !== null && runDirectory(activeRun) === pathPrefix;
  const drawingElsewhere = activeRun !== null && !drawingHere;
  const busy = activeRun !== null || start.isPending;

  const view: DiagramView | null =
    stored.data != null
      ? storedView(stored.data)
      : live.data !== undefined
        ? liveView(live.data, pathPrefix)
        : null;
  const artifact = stored.data?.artifact ?? null;
  const outcome = stored.data?.data.labelling ?? null;
  const note = outcome === null ? null : labellingNote(outcome);
  const blockedByAcknowledgement = needsAcknowledgement(repository.data);

  // The last attempt for this directory failed, and nothing newer replaced it.
  const failedRun =
    run !== null &&
    run.status === 'failed' &&
    runDirectory(run) === pathPrefix &&
    (artifact === null || run.createdAt > artifact.updatedAt)
      ? run
      : null;

  const loading = stored.isPending || (stored.data === null && live.isPending);
  const loadError = stored.isError ? stored : live.isError ? live : null;
  const crumbs = breadcrumbs(pathPrefix);

  function draw() {
    start.mutate(pathPrefix);
  }

  return (
    <div className="space-y-6">
      {heading}

      <nav aria-label="Directory" className="text-sm text-slate-400">
        <ol className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <li>
            {pathPrefix === '' ? (
              <span aria-current="page" className="text-slate-100">
                Whole repository
              </span>
            ) : (
              <Link to={architecturePath(repositoryId, '')} className={LINK_CLASS}>
                Whole repository
              </Link>
            )}
          </li>
          {crumbs.map((crumb, index) => (
            <li key={crumb.path} className="flex items-center gap-x-2">
              <span aria-hidden="true">/</span>
              {index === crumbs.length - 1 ? (
                <span aria-current="page" className="font-mono text-slate-100">
                  {crumb.name}
                </span>
              ) : (
                <Link
                  to={architecturePath(repositoryId, crumb.path)}
                  className={`${LINK_CLASS} font-mono`}
                >
                  {crumb.name}
                </Link>
              )}
            </li>
          ))}
        </ol>
      </nav>

      {drawingHere ? (
        <p role="status" className={INFO_CLASS}>
          {runProgress(activeRun)}
        </p>
      ) : null}

      {drawingElsewhere ? (
        <p className={INFO_CLASS}>
          The diagram of{' '}
          <Link
            to={architecturePath(repositoryId, runDirectory(activeRun))}
            className="text-sky-400 underline-offset-4 hover:underline"
          >
            {directoryName(runDirectory(activeRun))}
          </Link>{' '}
          is being drawn. One diagram is drawn at a time.
        </p>
      ) : null}

      {start.isError ? (
        <ErrorMessage title="Could not start drawing the diagram" error={start.error} />
      ) : null}

      {failedRun !== null && !start.isError ? (
        <div role="alert" className={NOTICE_CLASS}>
          <p>
            The last attempt to draw this diagram failed
            {failedRun.errorMessage ? `: ${failedRun.errorMessage}` : '.'}
          </p>
        </div>
      ) : null}

      {loading ? (
        <p role="status" className="text-sm text-slate-400">
          Loading the diagram…
        </p>
      ) : null}

      {loadError !== null ? (
        <ErrorMessage
          title="Could not load the diagram"
          error={loadError.error}
          onRetry={() => void loadError.refetch()}
        />
      ) : null}

      {view !== null && loadError === null ? (
        <>
          {artifact?.stale ? (
            <div role="note" className={NOTICE_CLASS}>
              <p>
                This diagram was drawn at commit{' '}
                <span className="font-mono">{artifact.commitSha?.slice(0, 7) ?? 'unknown'}</span>;
                the repository has been indexed again since. Drawing it again keeps the names where
                the directories and imports have not changed.
              </p>
              <button type="button" onClick={draw} disabled={busy} className={NOTICE_BUTTON_CLASS}>
                Draw again
              </button>
            </div>
          ) : null}

          {note !== null ? (
            <div role="note" className={NOTICE_CLASS}>
              <p>{note}</p>
              {outcome === 'no_consent' && blockedByAcknowledgement ? (
                <button
                  type="button"
                  onClick={() => {
                    setAcknowledging(true);
                  }}
                  className={NOTICE_BUTTON_CLASS}
                >
                  Review AI processing…
                </button>
              ) : null}
              {artifact !== null &&
              !artifact.stale &&
              outcome !== null &&
              labellingCanBeRetried(outcome) &&
              !(outcome === 'no_consent' && blockedByAcknowledgement) ? (
                <button
                  type="button"
                  onClick={draw}
                  disabled={busy}
                  className={NOTICE_BUTTON_CLASS}
                >
                  Draw again
                </button>
              ) : null}
            </div>
          ) : null}

          {view.source === 'live' && view.nodes.length === 1 ? (
            <p className={INFO_CLASS}>
              All indexed files of {directoryName(pathPrefix)} are in one directory, so there is
              nothing more to draw than this box.
            </p>
          ) : null}

          {view.source === 'live' && view.nodes.length > 1 ? (
            <div className={INFO_CLASS}>
              <p>
                Drawn from the dependency graph, by path only. CodeAtlas can keep this diagram and
                have an AI model name the directories, group them and describe how they fit
                together. That sends directory paths, file and import counts and package names to
                the AI service, never code.
              </p>
              {blockedByAcknowledgement ? (
                <>
                  <p className="mt-2 text-amber-100">
                    This repository is private, so that happens only after you agree to AI
                    processing for it.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setAcknowledging(true);
                    }}
                    className={NOTICE_BUTTON_CLASS}
                  >
                    Review AI processing…
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={draw}
                  disabled={busy}
                  className={`${PRIMARY_BUTTON_CLASS} mt-3`}
                >
                  {start.isPending ? 'Starting…' : 'Generate labels'}
                </button>
              )}
            </div>
          ) : null}

          {view.nodes.length === 0 ? (
            <p className="text-sm text-slate-400">
              Nothing to draw: no indexed files were found in {directoryName(pathPrefix)}.
            </p>
          ) : (
            <>
              <figure className="rounded-lg border border-slate-800 bg-slate-900/50 p-4">
                <Mermaid
                  text={view.mermaid}
                  label={`Diagram of ${directoryName(pathPrefix)}: ${diagramSummary(view)}`}
                />
                <figcaption className="mt-3 text-xs text-slate-500">
                  {diagramSummary(view)}. An arrow points from a directory to one it imports from; a
                  number on it counts the import statements.
                  {artifact !== null && artifact.commitSha !== null
                    ? ` Drawn at commit ${artifact.commitSha.slice(0, 7)}.`
                    : ''}
                  {artifact?.model ? ` Names by ${artifact.model}.` : ''}
                </figcaption>
              </figure>

              <DiagramDetails repositoryId={repositoryId} view={view} />

              <details className="text-sm">
                <summary className="cursor-pointer text-slate-400 hover:text-slate-200">
                  Mermaid text of this diagram
                </summary>
                <pre className="mt-2 overflow-x-auto rounded-md border border-slate-800 bg-slate-950 p-3 font-mono text-xs text-slate-300">
                  {view.mermaid}
                </pre>
              </details>
            </>
          )}
        </>
      ) : null}

      {acknowledging ? (
        <AcknowledgeDialog
          repository={repository.data}
          onClose={() => {
            setAcknowledging(false);
          }}
        />
      ) : null}
    </div>
  );
}
