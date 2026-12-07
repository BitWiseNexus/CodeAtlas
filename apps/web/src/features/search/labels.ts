import {
  searchBodySchema,
  type AiUsage,
  type SearchBody,
  type SearchMatch,
  type SearchMode,
  type SearchResponse,
  type SymbolKind,
} from '@codeatlas/shared';
import { CODE_SEARCH_LIMIT } from '../../lib/api/search';
import { formatDateTime } from '../indexing/labels';

export const SEARCH_MODE_LABELS: Record<SearchMode, string> = {
  hybrid: 'Meaning, words and names',
  semantic: 'Meaning only',
  lexical: 'Words and names only',
};

const MATCH_LABELS: Record<SearchMatch, string> = {
  vector: 'Meaning',
  lexical: 'Words',
  symbol: 'Name',
};

/** How a result was found, in a word. */
export function matchLabel(match: SearchMatch): string {
  return MATCH_LABELS[match];
}

/** What the search form holds, as typed. */
export interface SearchFormValues {
  query: string;
  mode: SearchMode;
  /** A directory, with or without slashes around it. */
  directory: string;
  /** Language names separated by commas. */
  languages: string;
  /** One kind of symbol, or the empty string for any. */
  kind: SymbolKind | '';
}

/**
 * The request for what was typed, or `null` when it cannot be one (nothing to look for, or
 * a directory that is not a path inside the repository).
 */
export function toSearchBody(values: SearchFormValues): SearchBody | null {
  const parsed = searchBodySchema.safeParse({
    query: values.query,
    mode: values.mode,
    limit: CODE_SEARCH_LIMIT,
    filters: {
      pathPrefix: values.directory.trim().replace(/^\/+|\/+$/g, ''),
      languages: values.languages
        .split(',')
        .map((language) => language.trim())
        .filter((language) => language !== ''),
      kinds: values.kind === '' ? [] : [values.kind],
    },
  });
  return parsed.success ? parsed.data : null;
}

/**
 * The search a page was opened with. It travels in the browser's history entry, not in
 * the address, so going back to the page brings the results back while what was asked
 * stays out of every address. Anything else found there is ignored.
 */
export function readSearchState(state: unknown): SearchBody | null {
  if (typeof state !== 'object' || state === null || !('search' in state)) {
    return null;
  }
  const parsed = searchBodySchema.safeParse(state.search);
  return parsed.success ? parsed.data : null;
}

/**
 * What to tell the user when the search by meaning did not take part, or only in part.
 * `null` when there is nothing to say.
 */
export function semanticNotice(meta: SearchResponse['meta']): string | null {
  const fallback = 'These results were matched by words and names only.';
  switch (meta.semantic) {
    case 'used':
    case 'not_requested':
      return null;
    case 'partial':
      return `The code is still being embedded: ${meta.embeddedChunks.toLocaleString()} of ${meta.totalChunks.toLocaleString()} chunks can be found by meaning so far.`;
    case 'not_configured':
      return `This server has no AI key. ${fallback}`;
    case 'ack_required':
      return `This repository is private and AI processing has not been agreed to for it. ${fallback}`;
    case 'no_embeddings':
      return `This repository has not been embedded yet; index it again to embed its code. ${fallback}`;
    case 'quota_exhausted':
      return `The AI quota is used up for now. ${fallback}`;
    case 'unavailable':
      return `The AI service could not be reached. ${fallback}`;
  }
}

/** One line about today's use of the embedding quota, or `null` when there is none to show. */
export function usageText(usage: AiUsage): string | null {
  if (!usage.configured) {
    return 'AI features are off on this server: no AI key is configured.';
  }
  const embedding = usage.roles.find((role) => role.role === 'embedding');
  if (embedding === undefined) {
    return null;
  }
  const used = `AI usage today: ${embedding.requestsToday.toLocaleString()} of ${embedding.limits.requestsPerDay.toLocaleString()} embedding requests`;
  return embedding.blockedUntil === null
    ? `${used} · resets ${formatDateTime(usage.resetsAt)}`
    : `${used} · paused by the AI service until ${formatDateTime(embedding.blockedUntil)}`;
}
