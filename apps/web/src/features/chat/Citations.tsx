import { hasIndexedContent, type ChatCitation, type Repository } from '@codeatlas/shared';
import { Link } from 'react-router';
import { ErrorMessage } from '../../components/ErrorMessage';
import { useFileContent, useFileTree } from '../files/queries';
import { explorerLink, githubPermalink, locationText, parentDirectory } from './labels';

/** Most lines a preview shows; the file explorer shows the rest. */
const PREVIEW_MAX_LINES = 80;

const ACTION_CLASS =
  'text-xs text-sky-400 underline-offset-4 hover:text-sky-300 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400';

interface CitationChipProps {
  citation: ChatCitation;
  open: boolean;
  onToggle: (ref: string) => void;
}

/** `S1` in an answer: shows the cited lines below the answer, and hides them again. */
export function CitationChip({ citation, open, onToggle }: CitationChipProps) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={`Source ${citation.ref}: ${locationText(citation)}`}
      title={locationText(citation)}
      onClick={() => {
        onToggle(citation.ref);
      }}
      className={`mx-0.5 inline-flex items-center rounded border px-1 align-baseline font-mono text-[11px] leading-4 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sky-400 ${
        open
          ? 'border-sky-500 bg-sky-900/60 text-sky-100'
          : 'border-slate-600 bg-slate-800 text-sky-300 hover:border-sky-600'
      }`}
    >
      {citation.ref}
    </button>
  );
}

interface CitationPreviewProps {
  repository: Repository;
  citation: ChatCitation;
  /** The commit the answer read its sources from; `null` while it is being written. */
  commitSha: string | null;
  onClose: () => void;
}

/**
 * The lines a citation points at, read from the current index, with the ways to see them
 * in place: the file explorer, and GitHub at the commit the answer was read from. The
 * lines are shown as text, never as markup.
 */
export function CitationPreview({
  repository,
  citation,
  commitSha,
  onClose,
}: CitationPreviewProps) {
  // Citations carry a path, the explorer works with file IDs: the file's directory lists it.
  const tree = useFileTree(repository.id, parentDirectory(citation.path));
  const entry = tree.data?.entries.find(
    (item) => item.type === 'file' && item.path === citation.path,
  );
  const file = entry?.type === 'file' ? entry : undefined;
  const indexed = file !== undefined && hasIndexedContent(file.parseStatus);
  const content = useFileContent(repository.id, file?.id ?? null, indexed);

  const permalink = githubPermalink(repository.htmlUrl, commitSha, citation);
  const reindexed =
    commitSha !== null &&
    repository.indexedCommitSha !== null &&
    repository.indexedCommitSha !== commitSha;

  const lines = content.data?.content.split('\n') ?? [];
  const last = Math.min(citation.endLine, citation.startLine + PREVIEW_MAX_LINES - 1);
  const shown = lines.slice(citation.startLine - 1, last);

  return (
    <section
      aria-label={`Source ${citation.ref}`}
      className="rounded-lg border border-slate-700 bg-slate-900/70"
    >
      <header className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-slate-800 px-3 py-2">
        <span className="font-mono text-xs break-all text-slate-200">
          <span className="text-sky-300">{citation.ref}</span> {locationText(citation)}
        </span>
        <span className="ml-auto flex flex-wrap gap-x-4">
          {file !== undefined ? (
            <Link to={explorerLink(repository.id, file.id, citation)} className={ACTION_CLASS}>
              Open in file explorer
            </Link>
          ) : null}
          {permalink !== null ? (
            <a href={permalink} target="_blank" rel="noopener noreferrer" className={ACTION_CLASS}>
              View on GitHub
            </a>
          ) : null}
          <button type="button" onClick={onClose} className={ACTION_CLASS}>
            Close
          </button>
        </span>
      </header>

      {reindexed ? (
        <p className="border-b border-slate-800 px-3 py-1.5 text-xs text-amber-200">
          The repository was indexed again after this answer, so these lines may have moved. The
          GitHub link shows them as the answer read them.
        </p>
      ) : null}

      {tree.isPending || (indexed && content.isPending) ? (
        <p role="status" className="px-3 py-2 text-xs text-slate-400">
          Loading the code…
        </p>
      ) : null}
      {tree.isError ? (
        <div className="p-3">
          <ErrorMessage
            title="Could not load the code"
            error={tree.error}
            onRetry={() => void tree.refetch()}
          />
        </div>
      ) : null}
      {content.isError ? (
        <div className="p-3">
          <ErrorMessage
            title="Could not load the code"
            error={content.error}
            onRetry={() => void content.refetch()}
          />
        </div>
      ) : null}
      {tree.data !== undefined && !indexed ? (
        <p className="px-3 py-2 text-xs text-slate-400">
          This file is no longer in the index.
          {permalink !== null ? ' The GitHub link shows the lines the answer read.' : ''}
        </p>
      ) : null}

      {content.data !== undefined ? (
        shown.length === 0 ? (
          <p className="px-3 py-2 text-xs text-slate-400">
            The file is shorter now than when the answer was written.
          </p>
        ) : (
          <pre className="max-h-96 overflow-auto px-3 py-2 font-mono text-xs leading-5 text-slate-200">
            <code>
              {shown.map((line, index) => (
                // The lines of one preview never move, so their place identifies them.
                <span key={index} className="block">
                  <span
                    aria-hidden="true"
                    className="mr-4 inline-block w-10 text-right text-slate-600 select-none"
                  >
                    {citation.startLine + index}
                  </span>
                  {line}
                </span>
              ))}
            </code>
            {last < citation.endLine ? (
              <span className="mt-1 block font-sans text-slate-400">
                {(citation.endLine - last).toLocaleString()} more lines in the file explorer.
              </span>
            ) : null}
          </pre>
        )
      ) : null}
    </section>
  );
}
