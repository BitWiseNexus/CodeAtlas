import type { SearchResult } from '@codeatlas/shared';
import { Link } from 'react-router';
import { symbolKindLabel } from '../files/labels';
import { matchLabel } from './labels';

interface SearchResultCardProps {
  repositoryId: string;
  result: SearchResult;
}

/** Where a result leads: its file in the explorer, with its symbol selected if it has one. */
function explorerLink(repositoryId: string, result: SearchResult): string {
  const params = new URLSearchParams({ file: result.fileId });
  if (result.symbol !== null) {
    params.set('symbol', result.symbol.id);
  }
  return `/repos/${repositoryId}/files?${params.toString()}`;
}

/**
 * One search result: where it is, what it belongs to, how it was found, and a few of its
 * lines. The lines are shown as text, never as markup.
 */
export function SearchResultCard({ repositoryId, result }: SearchResultCardProps) {
  const lines = result.snippet.split('\n');

  return (
    <article className="rounded-lg border border-slate-800 bg-slate-900/50">
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-slate-800 px-4 py-2">
        <Link
          to={explorerLink(repositoryId, result)}
          className="font-mono text-sm break-all text-sky-400 underline-offset-4 hover:text-sky-300 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
        >
          {result.path}
        </Link>
        <span className="text-xs text-slate-500">
          lines {result.startLine.toLocaleString()}–{result.endLine.toLocaleString()}
        </span>
        {result.symbol !== null ? (
          <span className="text-xs text-slate-300">
            <span className="font-mono">{result.symbol.qualifiedName}</span>
            <span className="text-slate-500"> · {symbolKindLabel(result.symbol.kind)}</span>
          </span>
        ) : null}
        <ul aria-label="Found by" className="ml-auto flex gap-1.5">
          {result.matchedBy.map((match) => (
            <li
              key={match}
              className="rounded-full border border-slate-700 px-2 py-0.5 text-xs text-slate-300"
            >
              {matchLabel(match)}
            </li>
          ))}
        </ul>
      </header>
      <pre className="overflow-x-auto px-4 py-3 font-mono text-xs leading-5 text-slate-200">
        <code>
          {lines.map((line, index) => (
            // Lines of one snippet never move, so their place identifies them.
            <span key={index} className="block">
              <span
                aria-hidden="true"
                className="mr-4 inline-block w-10 text-right text-slate-600 select-none"
              >
                {result.snippetStartLine + index}
              </span>
              {line}
            </span>
          ))}
        </code>
      </pre>
    </article>
  );
}
