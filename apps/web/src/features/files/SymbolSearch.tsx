import type { SymbolMatch } from '@codeatlas/shared';
import { useId, useState } from 'react';
import { ErrorMessage } from '../../components/ErrorMessage';
import { symbolKindLabel } from './labels';
import { SYMBOL_SEARCH_MIN_LENGTH, useSymbolSearch } from './queries';

interface SymbolSearchProps {
  repositoryId: string;
  onSelect: (match: SymbolMatch) => void;
}

/** Finds a function, class or other symbol by name anywhere in the repository. */
export function SymbolSearch({ repositoryId, onSelect }: SymbolSearchProps) {
  const [text, setText] = useState('');
  const inputId = useId();
  const search = useSymbolSearch(repositoryId, text);
  // Results belong to what was typed; once the box is cleared they are gone.
  const active = text.trim().length >= SYMBOL_SEARCH_MIN_LENGTH && search.enabled;

  return (
    <div role="search" aria-label="Symbols">
      <label htmlFor={inputId} className="mb-1 block text-xs font-medium text-slate-400">
        Find a symbol
      </label>
      <input
        id={inputId}
        type="search"
        value={text}
        maxLength={100}
        autoComplete="off"
        spellCheck={false}
        placeholder="Function, class, type…"
        onChange={(event) => {
          setText(event.target.value);
        }}
        className="w-full rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-sm text-slate-100 placeholder:text-slate-500 focus-visible:outline-2 focus-visible:outline-sky-400"
      />

      {active && search.isPending ? (
        <p role="status" className="mt-2 text-sm text-slate-500">
          Searching…
        </p>
      ) : null}
      {active && search.isError ? (
        <div className="mt-2">
          <ErrorMessage
            title="Could not search"
            error={search.error}
            onRetry={() => void search.refetch()}
          />
        </div>
      ) : null}
      {active && search.data !== undefined && search.data.length === 0 ? (
        <p className="mt-2 text-sm text-slate-500">No symbol matches “{search.query}”.</p>
      ) : null}
      {active && search.data !== undefined && search.data.length > 0 ? (
        <ul
          aria-label="Matching symbols"
          className="mt-2 max-h-64 space-y-0.5 overflow-auto rounded-md border border-slate-800 p-1"
        >
          {search.data.map((match) => (
            <li key={match.id}>
              <button
                type="button"
                onClick={() => {
                  onSelect(match);
                }}
                className="w-full rounded px-1.5 py-1 text-left hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-sky-400"
              >
                <span className="flex items-baseline gap-2">
                  <span className="truncate font-mono text-xs text-slate-100">
                    {match.qualifiedName}
                  </span>
                  <span className="ml-auto shrink-0 text-xs text-slate-500">
                    {symbolKindLabel(match.kind)}
                  </span>
                </span>
                <span className="block truncate text-xs text-slate-500">
                  {match.file.path}:{match.startLine}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
