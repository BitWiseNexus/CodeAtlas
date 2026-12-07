import type { SearchMatch } from '@codeatlas/shared';

/** The constant of Reciprocal Rank Fusion: how quickly a list's lower ranks stop counting. */
const RRF_K = 60;
/**
 * Added once to a chunk whose symbol was asked for by name. About a third of what the top
 * place of one list is worth: enough to settle a near tie, not enough to override two lists.
 */
const SYMBOL_BOOST = 0.005;

export interface RankedList {
  source: SearchMatch;
  /** Chunk IDs, best first. */
  ids: readonly string[];
}

export interface FusedResult {
  id: string;
  score: number;
  matchedBy: SearchMatch[];
}

/**
 * Merges ranked lists into one by Reciprocal Rank Fusion: a chunk scores `1 / (60 + rank)`
 * in every list it appears in, and the sums are compared. Only ranks count, so lists
 * whose own scores mean different things (a distance, a text rank) can be merged.
 * Best first; equal scores are ordered by ID so the answer is stable.
 */
export function fuse(lists: readonly RankedList[]): FusedResult[] {
  const results = new Map<string, FusedResult>();
  for (const list of lists) {
    list.ids.forEach((id, index) => {
      let result = results.get(id);
      if (result === undefined) {
        result = { id, score: 0, matchedBy: [] };
        results.set(id, result);
      }
      if (result.matchedBy.includes(list.source)) {
        return;
      }
      result.matchedBy.push(list.source);
      result.score += 1 / (RRF_K + index + 1) + (list.source === 'symbol' ? SYMBOL_BOOST : 0);
    });
  }
  return [...results.values()].sort(
    (a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}
