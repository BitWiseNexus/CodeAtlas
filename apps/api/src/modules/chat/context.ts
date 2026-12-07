import type { ReferenceKind } from '../../generated/prisma/client.js';
import type { Candidate, Relationships, SymbolPlace } from './retrieval.js';

/** Estimated tokens the whole prompt of an answer may use (`AI_AND_RAG.md` §6). */
export const DEFAULT_CONTEXT_TOKENS = 24_000;
/** The part of the sources' budget that chunks reached through the graph may take. */
export const EXPANDED_SHARE = 0.35;
/** What the tag around a source and its attributes are counted as. */
const SOURCE_OVERHEAD_TOKENS = 25;
/** Most relationship notes given to the model. */
export const MAX_RELATIONSHIP_NOTES = 40;

/** One numbered source of the context: one chunk, or adjacent chunks of one file merged. */
export interface ContextSource {
  /** `S1`, `S2`, ... in the order the model reads them. */
  ref: string;
  /** The first chunk of the source, which a citation points at. */
  chunkId: string;
  chunkIds: string[];
  fileId: string;
  path: string;
  startLine: number;
  endLine: number;
  content: string;
  /** The symbols the merged chunks belong to, in line order, without repeats. */
  symbolIds: string[];
  symbols: string[];
  /** Holds at least one seed: what search found, not only what the graph led to. */
  primary: boolean;
  /** The best score of its chunks. */
  score: number;
}

export interface SelectedSources {
  sources: ContextSource[];
  /** Estimated tokens of the chunks taken, tags included. */
  usedTokens: number;
  /** The part of `usedTokens` taken by chunks reached through the graph. */
  expandedTokens: number;
  /** Candidates left out for want of room. */
  leftOut: number;
}

function costOf(candidate: Candidate): number {
  return candidate.tokenEstimate + SOURCE_OVERHEAD_TOKENS;
}

/**
 * Picks the candidates that fit and turns them into numbered sources:
 *
 * 1. In score order, a candidate is taken when it fits into what is left of the budget;
 *    one reached through the graph also has to fit into its share (35%). One that does
 *    not fit is passed over, and smaller ones after it may still be taken.
 * 2. Chunks of one file that overlap or touch are merged into one source.
 * 3. Files are ordered by their best score, the sources of a file by line, so the model
 *    reads each file's code in order.
 * 4. The sources are numbered in that order.
 */
export function selectSources(
  candidates: readonly Candidate[],
  budgetTokens: number,
  expandedShare = EXPANDED_SHARE,
): SelectedSources {
  const ordered = [...candidates].sort(
    (a, b) =>
      b.score - a.score ||
      Number(b.primary) - Number(a.primary) ||
      (a.chunkId < b.chunkId ? -1 : a.chunkId > b.chunkId ? 1 : 0),
  );
  const expandedBudget = Math.floor(budgetTokens * expandedShare);
  const taken: Candidate[] = [];
  let usedTokens = 0;
  let expandedTokens = 0;
  for (const candidate of ordered) {
    const cost = costOf(candidate);
    if (usedTokens + cost > budgetTokens) {
      continue;
    }
    if (!candidate.primary) {
      if (expandedTokens + cost > expandedBudget) {
        continue;
      }
      expandedTokens += cost;
    }
    usedTokens += cost;
    taken.push(candidate);
  }

  // Merge within each file.
  const byFile = new Map<string, Candidate[]>();
  for (const candidate of taken) {
    const list = byFile.get(candidate.fileId) ?? [];
    list.push(candidate);
    byFile.set(candidate.fileId, list);
  }
  const groups: Omit<ContextSource, 'ref'>[][] = [];
  for (const list of byFile.values()) {
    list.sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
    const merged: Omit<ContextSource, 'ref'>[] = [];
    for (const chunk of list) {
      const last = merged.at(-1);
      if (last !== undefined && chunk.startLine <= last.endLine + 1) {
        if (chunk.endLine > last.endLine) {
          // Chunks are whole lines; where two overlap they agree. Only the lines after
          // the end of what is there already are added.
          const lines = chunk.content.split('\n');
          last.content = [
            ...last.content.split('\n'),
            ...lines.slice(last.endLine - chunk.startLine + 1),
          ].join('\n');
          last.endLine = chunk.endLine;
        }
        last.chunkIds.push(chunk.chunkId);
        if (chunk.symbolId !== null && !last.symbolIds.includes(chunk.symbolId)) {
          last.symbolIds.push(chunk.symbolId);
          last.symbols.push(chunk.symbolName ?? '');
        }
        last.primary ||= chunk.primary;
        last.score = Math.max(last.score, chunk.score);
        continue;
      }
      merged.push({
        chunkId: chunk.chunkId,
        chunkIds: [chunk.chunkId],
        fileId: chunk.fileId,
        path: chunk.path,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        content: chunk.content,
        symbolIds: chunk.symbolId === null ? [] : [chunk.symbolId],
        symbols: chunk.symbolId === null ? [] : [chunk.symbolName ?? ''],
        primary: chunk.primary,
        score: chunk.score,
      });
    }
    groups.push(merged);
  }

  const best = (group: readonly Omit<ContextSource, 'ref'>[]) =>
    Math.max(...group.map((source) => source.score));
  groups.sort(
    (a, b) =>
      best(b) - best(a) ||
      ((a[0]?.path ?? '') < (b[0]?.path ?? '')
        ? -1
        : (a[0]?.path ?? '') > (b[0]?.path ?? '')
          ? 1
          : 0),
  );
  const sources = groups
    .flat()
    .map((source, index) => ({ ref: `S${String(index + 1)}`, ...source }));
  return { sources, usedTokens, expandedTokens, leftOut: candidates.length - taken.length };
}

const VERBS: Readonly<Record<ReferenceKind, { sure: string; likely: string }>> = {
  call: { sure: 'calls', likely: 'appears to call' },
  instantiate: { sure: 'creates', likely: 'appears to create' },
  extends: { sure: 'extends', likely: 'appears to extend' },
  implements: { sure: 'implements', likely: 'appears to implement' },
  type_ref: { sure: 'uses the type', likely: 'appears to use the type' },
};

/**
 * The relationship notes (`AI_AND_RAG.md` §6 step 5), one line each, written from the
 * graph and never by the model. A link made by name alone is worded as a likelihood.
 *
 *     S1 SessionStore.refresh calls S4 decryptToken (src/crypto.ts:12)
 *     src/auth/tokens.ts (S2) is imported by: src/auth/routes.ts, src/app.ts and 2 more
 *
 * A symbol belongs to the source its first line is in; the location is where it starts.
 */
export function relationshipNotes(
  sources: readonly ContextSource[],
  { places, edges, importers }: Relationships,
): string[] {
  const where = new Map<string, { source: ContextSource; place: SymbolPlace }>();
  for (const place of places) {
    const source = sources.find(
      (candidate) =>
        candidate.fileId === place.fileId &&
        place.startLine >= candidate.startLine &&
        place.startLine <= candidate.endLine,
    );
    if (source !== undefined) {
      where.set(place.id, { source, place });
    }
  }

  const notes: string[] = [];
  for (const edge of edges) {
    const from = where.get(edge.sourceSymbolId);
    const to = where.get(edge.targetSymbolId);
    if (from === undefined || to === undefined) {
      continue;
    }
    const verb = VERBS[edge.kind][edge.resolution === 'name_match' ? 'likely' : 'sure'];
    notes.push(
      `${from.source.ref} ${from.place.qualifiedName} ${verb} ${to.source.ref} ${to.place.qualifiedName} (${to.source.path}:${String(to.place.startLine)})`,
    );
  }

  for (const list of importers) {
    const refs = sources
      .filter((source) => source.fileId === list.fileId)
      .map((source) => source.ref);
    const path = sources.find((source) => source.fileId === list.fileId)?.path;
    if (path === undefined) {
      continue;
    }
    const more = list.more > 0 ? ` and ${String(list.more)} more` : '';
    notes.push(`${path} (${refs.join(', ')}) is imported by: ${list.importers.join(', ')}${more}`);
  }
  return notes.slice(0, MAX_RELATIONSHIP_NOTES);
}
