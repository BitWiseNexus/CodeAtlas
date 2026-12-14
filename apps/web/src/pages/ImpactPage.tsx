import {
  IMPACT_FILE_LIMIT,
  IMPACT_MAX_DEPTH,
  type ImpactExplanation,
  type Repository,
} from '@codeatlas/shared';
import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { ErrorMessage } from '../components/ErrorMessage';
import { Mermaid } from '../components/Mermaid';
import { FilePicker } from '../features/impact/FilePicker';
import { ImpactResults } from '../features/impact/ImpactResults';
import {
  explanationCanBeRetried,
  explanationNote,
  impactAddress,
  impactDiagram,
  impactSummary,
  readSelection,
  selectionKey,
} from '../features/impact/labels';
import { useExplainImpact, useImpact } from '../features/impact/queries';
import { useRepository } from '../features/indexing/queries';
import { AcknowledgeDialog } from '../features/repositories/AcknowledgeDialog';
import { ApiClientError } from '../lib/api/client';
import type { ImpactSelection } from '../lib/api/impact';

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

const DEPTHS = Array.from({ length: IMPACT_MAX_DEPTH }, (_value, index) => index + 1);

function isMissing(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    (error.code === 'NOT_FOUND' || error.code === 'VALIDATION_ERROR')
  );
}

function needsAcknowledgement(repository: Repository): boolean {
  return repository.isPrivate && !repository.aiProcessingAcknowledged;
}

/**
 * What may be affected when files of a repository change. The files are chosen from the
 * tree and kept in the address (`?path=`, once per file, and `?depth=`), so a result can
 * be bookmarked. The result comes from the stored import graph; an account by an AI model
 * is asked for only with the button.
 */
export function ImpactPage() {
  const { repositoryId = '' } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const selection = readSelection(searchParams);
  const key = selectionKey(selection);

  const repository = useRepository(repositoryId);
  const [acknowledging, setAcknowledging] = useState(false);

  const data = repository.data;
  const usable =
    data !== undefined && data.status !== 'access_revoked' && data.indexedCommitSha !== null;

  const impact = useImpact(repositoryId, selection, usable);
  const explain = useExplainImpact(repositoryId);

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
      <h1 className="mt-3 text-2xl font-semibold tracking-tight">Impact</h1>
      <p className="mt-1 max-w-3xl text-sm text-slate-400">
        Choose the files you are about to change. CodeAtlas follows the imports backwards and lists
        the files that may be affected, each with the import that brings it in.
      </p>
    </div>
  );

  if (!usable) {
    return (
      <div className="space-y-4">
        {heading}
        <p className={NOTICE_CLASS}>
          {repository.data.status === 'access_revoked'
            ? 'GitHub no longer lets CodeAtlas read this repository, so its imports cannot be followed.'
            : 'This repository has not been indexed yet. Impact can be worked out once its first index is done.'}
        </p>
      </div>
    );
  }

  function show(next: ImpactSelection) {
    void navigate(impactAddress(repositoryId, next));
  }

  // An account belongs to the selection it was asked for; another selection has none yet.
  const explainedHere = explain.variables !== undefined && selectionKey(explain.variables) === key;
  const explanation: ImpactExplanation | null =
    explainedHere && explain.data !== undefined ? explain.data.explanation : null;
  const explaining = explainedHere && explain.isPending;
  const explainError = explainedHere && explain.isError ? explain.error : null;
  const note = explanation === null ? null : explanationNote(explanation.status);
  const blockedByAcknowledgement = needsAcknowledgement(repository.data);

  const result = impact.data;
  const diagram = result !== undefined && result.affected.length > 0 ? impactDiagram(result) : null;
  const notes = new Map(
    explanation?.status === 'generated'
      ? explanation.notes.map((entry) => [entry.fileId, entry.note])
      : [],
  );
  const changedNotes =
    result === undefined
      ? []
      : result.changed.flatMap((file) => {
          const text = notes.get(file.id);
          return text === undefined ? [] : [{ file, text }];
        });

  return (
    <div className="space-y-6">
      {heading}

      <FilePicker
        repositoryId={repositoryId}
        paths={selection.paths}
        onAdd={(path) => {
          show({ ...selection, paths: [...selection.paths, path] });
        }}
        onRemove={(path) => {
          show({ ...selection, paths: selection.paths.filter((chosen) => chosen !== path) });
        }}
      />

      <label className="flex flex-wrap items-center gap-2 text-sm text-slate-300">
        Follow imports up to
        <select
          value={selection.maxDepth}
          onChange={(event) => {
            show({ ...selection, maxDepth: Number(event.target.value) });
          }}
          className="rounded-md border border-slate-600 bg-slate-900 px-2 py-1 text-slate-100 focus-visible:outline-2 focus-visible:outline-sky-400"
        >
          {DEPTHS.map((depth) => (
            <option key={depth} value={depth}>
              {depth}
            </option>
          ))}
        </select>
        {selection.maxDepth === 1 ? 'step from a changed file' : 'steps from a changed file'}
      </label>

      {selection.paths.length > 0 && impact.isPending ? (
        <p role="status" className="text-sm text-slate-400">
          Working out what is affected…
        </p>
      ) : null}

      {impact.isError ? (
        <ErrorMessage
          title="Could not work out the impact"
          error={impact.error}
          onRetry={() => void impact.refetch()}
        />
      ) : null}

      {result !== undefined && selection.paths.length > 0 ? (
        <>
          <p className="text-base text-slate-100">{impactSummary(result)}</p>

          {result.unknownPaths.length > 0 ? (
            <div role="note" className={NOTICE_CLASS}>
              <p>
                Not files of the index, so nothing could be followed from them:{' '}
                <span className="font-mono break-all">{result.unknownPaths.join(', ')}</span>. A
                file added or renamed since the last index is not known yet.
              </p>
            </div>
          ) : null}

          {result.truncated ? (
            <p role="note" className={NOTICE_CLASS}>
              {result.affectedCount.toLocaleString()} files are affected; the{' '}
              {IMPACT_FILE_LIMIT.toLocaleString()} nearest are listed.
            </p>
          ) : null}

          {result.affected.length > 0 ? (
            explanation?.status === 'generated' ? (
              <section aria-labelledby="explanation-heading" className="max-w-3xl">
                <h2 id="explanation-heading" className="text-base font-medium text-slate-100">
                  What this means
                </h2>
                <p className="mt-1 text-sm whitespace-pre-line text-slate-200">
                  {explanation.summary}
                </p>
                {changedNotes.length > 0 ? (
                  <ul aria-label="Notes on the changed files" className="mt-2 space-y-1">
                    {changedNotes.map(({ file, text }) => (
                      <li key={file.id} className="text-sm text-slate-300">
                        <span className="font-mono break-all text-slate-100">{file.path}</span>:{' '}
                        {text}
                      </li>
                    ))}
                  </ul>
                ) : null}
                <p className="mt-2 text-xs text-slate-500">
                  Written by an AI model{explanation.model ? ` (${explanation.model})` : ''} from
                  the paths, imports and symbol names listed below, not from the code. It can be
                  wrong; the list below is what the index shows.
                </p>
              </section>
            ) : (
              <div className={INFO_CLASS}>
                <p>
                  An AI model can describe this result in a few sentences. That sends the paths of
                  the changed and the affected files, which of them imports which, and the names of
                  the symbols they use to the AI service, never code.
                </p>
                {note !== null ? (
                  <p role="alert" className="mt-2 text-amber-100">
                    {note}
                  </p>
                ) : null}
                {explainError !== null ? (
                  <div className="mt-2">
                    <ErrorMessage title="Could not ask for an explanation" error={explainError} />
                  </div>
                ) : null}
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
                ) : explanation === null || explanationCanBeRetried(explanation.status) ? (
                  <button
                    type="button"
                    onClick={() => {
                      explain.mutate(selection);
                    }}
                    disabled={explaining}
                    className={`${PRIMARY_BUTTON_CLASS} mt-3`}
                  >
                    {explaining
                      ? 'Asking…'
                      : explanation === null
                        ? 'Explain with AI'
                        : 'Ask again'}
                  </button>
                ) : null}
              </div>
            )
          ) : null}

          {diagram !== null ? (
            <figure className="rounded-lg border border-slate-800 bg-slate-900/50 p-4">
              <Mermaid
                text={diagram.mermaid}
                label={`Diagram of the changed files and ${diagram.shown.toLocaleString()} affected files`}
              />
              <figcaption className="mt-3 text-xs text-slate-500">
                {diagram.shown < diagram.listed
                  ? `The changed files and the ${diagram.shown.toLocaleString()} nearest of the ${diagram.listed.toLocaleString()} listed files.`
                  : 'The changed files and the files listed below.'}{' '}
                An arrow points from a file to the file it imports on its way to a changed one.
              </figcaption>
            </figure>
          ) : null}

          {result.affected.length > 0 ? (
            <ImpactResults repositoryId={repositoryId} impact={result} notes={notes} />
          ) : null}

          {diagram !== null ? (
            <details className="text-sm">
              <summary className="cursor-pointer text-slate-400 hover:text-slate-200">
                Mermaid text of this diagram
              </summary>
              <pre className="mt-2 overflow-x-auto rounded-md border border-slate-800 bg-slate-950 p-3 font-mono text-xs text-slate-300">
                {diagram.mermaid}
              </pre>
            </details>
          ) : null}

          {result.changed.length > 0 ? (
            <p className="max-w-3xl text-xs text-slate-500">
              From the import statements of the index at commit{' '}
              <span className="font-mono">{result.commitSha.slice(0, 7)}</span>. A listed file may
              turn out not to be affected, and what the index cannot see (calls on values of unknown
              type, dependency injection, wiring at run time) is not listed.
            </p>
          ) : null}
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
