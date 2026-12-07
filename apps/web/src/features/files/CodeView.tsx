import type { ChunkRange } from '@codeatlas/shared';
import { Fragment, useEffect, useMemo, useRef } from 'react';
import { chunkTypeLabel } from './labels';

interface CodeViewProps {
  /** The file's text, lines separated by `\n`. */
  content: string;
  chunks: readonly ChunkRange[];
  /** Mark where each chunk begins. */
  showChunks: boolean;
  /** Lines to set apart, e.g. the selected symbol. */
  highlight: { startLine: number; endLine: number } | null;
}

/**
 * A file's text with line numbers. Plain text on purpose: repository content is shown
 * exactly as stored and never interpreted as markup.
 */
export function CodeView({ content, chunks, showChunks, highlight }: CodeViewProps) {
  const lines = useMemo(() => (content === '' ? [] : content.split('\n')), [content]);
  const container = useRef<HTMLDivElement>(null);

  const chunkStarts = useMemo(() => {
    const starts = new Map<number, ChunkRange[]>();
    for (const chunk of chunks) {
      starts.set(chunk.startLine, [...(starts.get(chunk.startLine) ?? []), chunk]);
    }
    return starts;
  }, [chunks]);

  const highlightStart = highlight?.startLine ?? null;
  useEffect(() => {
    if (highlightStart === null) {
      return;
    }
    const row = container.current?.querySelector<HTMLElement>(
      `[data-line="${String(highlightStart)}"]`,
    );
    // Not every environment can scroll (the test one cannot).
    if (row && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'center' });
    }
  }, [highlightStart, content]);

  if (lines.length === 0) {
    return <p className="text-sm text-slate-400">This file is empty.</p>;
  }

  const numberWidth = `${String(String(lines.length).length + 1)}ch`;

  return (
    <div
      ref={container}
      role="region"
      aria-label="File content"
      tabIndex={0}
      className="max-h-[75vh] overflow-auto rounded-lg border border-slate-800 bg-slate-950 py-2 font-mono text-xs leading-5 focus-visible:outline-2 focus-visible:outline-sky-400"
    >
      <div className="w-max min-w-full">
        {lines.map((line, index) => {
          const number = index + 1;
          const starting = showChunks ? (chunkStarts.get(number) ?? []) : [];
          const highlighted =
            highlight !== null && number >= highlight.startLine && number <= highlight.endLine;
          return (
            <Fragment key={number}>
              {starting.map((chunk) => (
                <div
                  key={chunk.id}
                  data-chunk-start={chunk.startLine}
                  className="mt-1 border-t border-dashed border-sky-800 px-3 pt-0.5 font-sans text-[11px] text-sky-300"
                >
                  {chunkTypeLabel(chunk.chunkType)} · lines {chunk.startLine}–{chunk.endLine} ·
                  about {chunk.tokenEstimate.toLocaleString()} tokens
                </div>
              ))}
              <div
                data-line={number}
                data-highlighted={highlighted ? 'true' : undefined}
                className={`flex ${highlighted ? 'bg-sky-950/60' : ''}`}
              >
                <span
                  aria-hidden="true"
                  style={{ width: numberWidth }}
                  className="mr-3 shrink-0 text-right text-slate-600 select-none"
                >
                  {number}
                </span>
                <span className="pr-4 whitespace-pre text-slate-200">{line}</span>
              </div>
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}
