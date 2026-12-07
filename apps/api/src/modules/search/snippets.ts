/** Lines shown of a result. */
const SNIPPET_LINES = 8;
/** Lines shown above the line that matched best, for context. */
const LINES_BEFORE = 2;
/** A longer line is cut, so one long line cannot make a result enormous. */
const MAX_LINE_LENGTH = 200;

/** Words of a query worth looking for in a line: lower case, at least three characters. */
export function snippetTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const word of query.split(/[^\p{L}\p{N}_$]+/u)) {
    if (word.length >= 3) {
      terms.add(word.toLowerCase());
    }
    // The parts of a camelCase or snake_case name are looked for too.
    for (const part of word.split(/_|(?<=[a-z0-9])(?=[A-Z])/)) {
      if (part.length >= 3) {
        terms.add(part.toLowerCase());
      }
    }
  }
  return [...terms];
}

/**
 * A few lines of a chunk to show in a result: the window around the line that contains
 * the most words of the query, or the top of the chunk when no line contains any.
 * `startLine` is the line of the file the snippet begins at.
 */
export function buildSnippet(
  content: string,
  chunkStartLine: number,
  terms: readonly string[],
): { snippet: string; startLine: number } {
  const lines = content.split('\n');

  let best = -1;
  let bestHits = 0;
  lines.forEach((line, index) => {
    const lower = line.toLowerCase();
    const hits = terms.reduce((count, term) => count + (lower.includes(term) ? 1 : 0), 0);
    if (hits > bestHits) {
      best = index;
      bestHits = hits;
    }
  });
  if (best === -1) {
    best = Math.max(
      0,
      lines.findIndex((line) => line.trim() !== ''),
    );
  }

  const start = Math.max(0, Math.min(best - LINES_BEFORE, lines.length - SNIPPET_LINES));
  const shown = lines.slice(start, start + SNIPPET_LINES);
  while (shown.length > 1 && shown.at(-1)?.trim() === '') {
    shown.pop();
  }
  return {
    snippet: shown
      .map((line) => (line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}…` : line))
      .join('\n'),
    startLine: chunkStartLine + start,
  };
}
