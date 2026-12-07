import type { SymbolSummary } from '@codeatlas/shared';
import { useMemo } from 'react';
import { ErrorMessage } from '../../components/ErrorMessage';
import { symbolKindLabel } from './labels';
import { useSymbol } from './queries';

interface SymbolOutlineProps {
  repositoryId: string;
  /** The file's symbols in source order. */
  symbols: readonly SymbolSummary[];
  selectedSymbolId: string | null;
  onSelect: (symbol: SymbolSummary) => void;
}

interface ItemsProps extends Omit<SymbolOutlineProps, 'symbols' | 'repositoryId'> {
  symbols: readonly SymbolSummary[];
  byParent: ReadonlyMap<string | null, SymbolSummary[]>;
}

function Items({ symbols, byParent, selectedSymbolId, onSelect }: ItemsProps) {
  return (
    <>
      {symbols.map((symbol) => {
        const members = byParent.get(symbol.id) ?? [];
        const selected = symbol.id === selectedSymbolId;
        return (
          <li key={symbol.id}>
            <button
              type="button"
              aria-current={selected ? 'true' : undefined}
              title={symbol.signature ?? undefined}
              onClick={() => {
                onSelect(symbol);
              }}
              className={`flex w-full items-baseline gap-2 rounded px-1.5 py-0.5 text-left text-sm hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-sky-400 ${selected ? 'bg-slate-800 text-white' : 'text-slate-300'}`}
            >
              <span className="truncate font-mono text-xs">{symbol.name}</span>
              <span className="ml-auto shrink-0 text-xs text-slate-500">
                {symbolKindLabel(symbol.kind)}
              </span>
            </button>
            {members.length > 0 ? (
              <ul
                aria-label={`Members of ${symbol.name}`}
                className="ml-3 border-l border-slate-800 pl-1.5"
              >
                <Items
                  symbols={members}
                  byParent={byParent}
                  selectedSymbolId={selectedSymbolId}
                  onSelect={onSelect}
                />
              </ul>
            ) : null}
          </li>
        );
      })}
    </>
  );
}

/** What is known about the selected symbol beyond its place in the outline. */
function SymbolCard({ repositoryId, symbolId }: { repositoryId: string; symbolId: string }) {
  const symbol = useSymbol(repositoryId, symbolId);

  if (symbol.isPending) {
    return (
      <p role="status" className="mt-3 text-sm text-slate-500">
        Loading symbol…
      </p>
    );
  }
  if (symbol.isError) {
    return (
      <div className="mt-3">
        <ErrorMessage
          title="Could not load this symbol"
          error={symbol.error}
          onRetry={() => void symbol.refetch()}
        />
      </div>
    );
  }

  const { data } = symbol;
  return (
    <section
      aria-label={`Symbol ${data.qualifiedName}`}
      className="mt-3 rounded-lg border border-slate-800 bg-slate-900/50 p-3 text-sm"
    >
      <h3 className="font-mono text-xs break-all text-slate-100">{data.qualifiedName}</h3>
      <p className="mt-1 text-xs text-slate-400">
        {data.isExported ? 'Exported ' : ''}
        {symbolKindLabel(data.kind)} · lines {data.startLine}–{data.endLine}
      </p>
      {data.signature !== null ? (
        <pre className="mt-2 overflow-x-auto rounded bg-slate-950 p-2 font-mono text-xs whitespace-pre-wrap text-slate-200">
          {data.signature}
        </pre>
      ) : null}
      {data.docstring !== null ? (
        <p className="mt-2 text-xs whitespace-pre-wrap text-slate-300">{data.docstring}</p>
      ) : null}
    </section>
  );
}

/** The symbols of a file, members nested under the class or namespace they belong to. */
export function SymbolOutline({
  repositoryId,
  symbols,
  selectedSymbolId,
  onSelect,
}: SymbolOutlineProps) {
  const tree = useMemo(() => {
    const known = new Set(symbols.map((symbol) => symbol.id));
    const byParent = new Map<string | null, SymbolSummary[]>();
    for (const symbol of symbols) {
      // A member whose parent is not in the list is shown at the top rather than lost.
      const parent =
        symbol.parentSymbolId !== null && known.has(symbol.parentSymbolId)
          ? symbol.parentSymbolId
          : null;
      byParent.set(parent, [...(byParent.get(parent) ?? []), symbol]);
    }
    return byParent;
  }, [symbols]);

  if (symbols.length === 0) {
    return <p className="text-sm text-slate-500">No symbols were found in this file.</p>;
  }

  const selected = symbols.some((symbol) => symbol.id === selectedSymbolId)
    ? selectedSymbolId
    : null;

  return (
    <div>
      <ul aria-label="Symbols in this file">
        <Items
          symbols={tree.get(null) ?? []}
          byParent={tree}
          selectedSymbolId={selected}
          onSelect={onSelect}
        />
      </ul>
      {selected !== null ? <SymbolCard repositoryId={repositoryId} symbolId={selected} /> : null}
    </div>
  );
}
