import { z } from 'zod';
import { directoryPathSchema, symbolKindSchema } from './code.js';

const NULL_BYTE = String.fromCharCode(0);

/** Longest text a search may ask for. */
export const SEARCH_QUERY_MAX_LENGTH = 500;
/** Most results one search returns. */
export const SEARCH_RESULT_LIMIT = 50;

/**
 * Which ways of finding chunks a search uses.
 *
 * - `hybrid`: by meaning, by words and by symbol name, merged. Falls back to words and
 *   names when searching by meaning is not possible; `meta.semantic` says so.
 * - `semantic`: by meaning only. Fails when that is not possible.
 * - `lexical`: by words and by symbol name only. Never calls the AI service.
 */
export const searchModeSchema = z.enum(['hybrid', 'semantic', 'lexical']);
export type SearchMode = z.infer<typeof searchModeSchema>;

export const searchFiltersSchema = z.strictObject({
  /** Only files under this directory. Compared literally. */
  pathPrefix: directoryPathSchema,
  /** Only files in one of these languages, by the name the file tree shows. */
  languages: z.array(z.string().trim().min(1).max(50)).max(20).default([]),
  /** Only chunks that belong to a symbol of one of these kinds. */
  kinds: z.array(symbolKindSchema).max(symbolKindSchema.options.length).default([]),
});
export type SearchFilters = z.infer<typeof searchFiltersSchema>;

export const searchBodySchema = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(SEARCH_QUERY_MAX_LENGTH)
    .refine((value) => !value.includes(NULL_BYTE), 'must not contain a null byte'),
  limit: z.number().int().min(1).max(SEARCH_RESULT_LIMIT).default(10),
  filters: searchFiltersSchema.default({ pathPrefix: '', languages: [], kinds: [] }),
  mode: searchModeSchema.default('hybrid'),
});
export type SearchBody = z.infer<typeof searchBodySchema>;

/** How a result was found. */
export const searchMatchSchema = z.enum(['vector', 'lexical', 'symbol']);
export type SearchMatch = z.infer<typeof searchMatchSchema>;

export const searchResultSchema = z.object({
  chunkId: z.uuid(),
  fileId: z.uuid(),
  path: z.string(),
  language: z.string().nullable(),
  /** The chunk's lines, 1-based and inclusive. */
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  /** The symbol the chunk belongs to, if it belongs to one. */
  symbol: z.object({ id: z.uuid(), qualifiedName: z.string(), kind: symbolKindSchema }).nullable(),
  /** A few lines of the chunk, chosen around the words of the query. Plain text. */
  snippet: z.string(),
  /** The line of the file the snippet starts at. */
  snippetStartLine: z.number().int().positive(),
  /** Higher is better. Only comparable within one answer. */
  score: z.number(),
  matchedBy: z.array(searchMatchSchema),
});
export type SearchResult = z.infer<typeof searchResultSchema>;

/**
 * Whether the search by meaning took part, and if not, why not.
 *
 * - `used`: it did, over every chunk.
 * - `partial`: it did, but some chunks have no embedding yet.
 * - `not_requested`: the mode was `lexical`.
 * - `not_configured`: this server has no AI key.
 * - `ack_required`: the repository is private and AI processing was not agreed to.
 * - `no_embeddings`: no chunk of the repository has been embedded yet.
 * - `quota_exhausted`: the AI quota is used up for now.
 * - `unavailable`: the AI service could not be reached.
 */
export const semanticStatusSchema = z.enum([
  'used',
  'partial',
  'not_requested',
  'not_configured',
  'ack_required',
  'no_embeddings',
  'quota_exhausted',
  'unavailable',
]);
export type SemanticStatus = z.infer<typeof semanticStatusSchema>;

export const searchResponseSchema = z.object({
  data: z.array(searchResultSchema),
  meta: z.object({
    mode: searchModeSchema,
    semantic: semanticStatusSchema,
    /** Chunks of the repository that can be found by meaning, and all of its chunks. */
    embeddedChunks: z.number().int().nonnegative(),
    totalChunks: z.number().int().nonnegative(),
  }),
});
export type SearchResponse = z.infer<typeof searchResponseSchema>;
