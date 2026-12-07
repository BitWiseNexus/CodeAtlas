import { z } from 'zod';

/** What became of a file when it was indexed. */
export const parseStatusSchema = z.enum([
  /** Accepted for indexing; not parsed yet. */
  'pending',
  /** Parsed with the grammar of its language. */
  'parsed',
  /** No grammar for it (or the parser failed): split by headings or by lines instead. */
  'fallback',
  /** Listed but left out; `skipReason` says why. */
  'skipped',
  /** Could not be processed at all. */
  'error',
]);
export type ParseStatus = z.infer<typeof parseStatusSchema>;

export const symbolKindSchema = z.enum([
  'function',
  'method',
  'class',
  'interface',
  'type_alias',
  'enum',
  'variable',
  'module',
]);
export type SymbolKind = z.infer<typeof symbolKindSchema>;

export const chunkTypeSchema = z.enum([
  'function',
  'method',
  'class',
  'class_header',
  'module_preamble',
  'block',
  'doc',
  'text',
]);
export type ChunkType = z.infer<typeof chunkTypeSchema>;

/** A file's content can be shown only if it was parsed or chunked. */
export function hasIndexedContent(parseStatus: ParseStatus): boolean {
  return parseStatus === 'parsed' || parseStatus === 'fallback';
}

// ── File tree ───────────────────────────────────────────────────────────────

/** PostgreSQL cannot store a null byte in text, so one can never match anything. */
const NULL_BYTE = String.fromCharCode(0);

/**
 * A directory relative to the repository root; omitted or empty means the root. Slashes
 * around it are ignored. It may not contain a `..` segment or a null byte.
 */
export const directoryPathSchema = z
  .string()
  .max(1024)
  .refine((value) => !value.includes(NULL_BYTE), 'must not contain a null byte')
  .refine((value) => !value.split('/').includes('..'), 'must not contain ".." segments')
  .default('')
  .transform((value) => value.replace(/^\/+|\/+$/g, ''));

export const fileTreeQuerySchema = z.strictObject({ path: directoryPathSchema });
export type FileTreeQuery = z.infer<typeof fileTreeQuerySchema>;

export const directoryEntrySchema = z.object({
  type: z.literal('directory'),
  name: z.string(),
  path: z.string(),
  /** Files anywhere beneath the directory, left-out ones included. */
  fileCount: z.number().int().nonnegative(),
});
export type DirectoryEntry = z.infer<typeof directoryEntrySchema>;

export const fileEntrySchema = z.object({
  type: z.literal('file'),
  id: z.uuid(),
  name: z.string(),
  path: z.string(),
  language: z.string().nullable(),
  sizeBytes: z.number().int().nonnegative(),
  lineCount: z.number().int().nonnegative(),
  parseStatus: parseStatusSchema,
  skipReason: z.string().nullable(),
});
export type FileEntry = z.infer<typeof fileEntrySchema>;

export const fileTreeEntrySchema = z.discriminatedUnion('type', [
  directoryEntrySchema,
  fileEntrySchema,
]);
export type FileTreeEntry = z.infer<typeof fileTreeEntrySchema>;

/** One level of the tree: directories first, then files, each in name order. */
export const fileTreeSchema = z.object({
  path: z.string(),
  entries: z.array(fileTreeEntrySchema),
});
export type FileTree = z.infer<typeof fileTreeSchema>;

export const fileTreeResponseSchema = z.object({ data: fileTreeSchema });
export type FileTreeResponse = z.infer<typeof fileTreeResponseSchema>;

// ── Symbols ─────────────────────────────────────────────────────────────────

export const symbolSummarySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  /** The name with its enclosing symbols, e.g. `AuthService.login`. */
  qualifiedName: z.string(),
  kind: symbolKindSchema,
  /** The declaration without its body. */
  signature: z.string().nullable(),
  /** 1-based, inclusive. */
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  isExported: z.boolean(),
  /** The class or namespace this symbol is a member of. */
  parentSymbolId: z.uuid().nullable(),
});
export type SymbolSummary = z.infer<typeof symbolSummarySchema>;

/** Enough of a file to name it and to link to it. */
export const fileRefSchema = z.object({
  id: z.uuid(),
  path: z.string(),
  language: z.string().nullable(),
});
export type FileRef = z.infer<typeof fileRefSchema>;

/** A symbol together with the file it is in. */
export const symbolMatchSchema = symbolSummarySchema.extend({ file: fileRefSchema });
export type SymbolMatch = z.infer<typeof symbolMatchSchema>;

/**
 * `q` is matched against symbol names without regard to case: exact matches first, then
 * names that start with it, then names that contain it.
 */
export const symbolSearchQuerySchema = z.strictObject({
  q: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .refine((value) => !value.includes(NULL_BYTE), 'must not contain a null byte'),
  kind: symbolKindSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type SymbolSearchQuery = z.infer<typeof symbolSearchQuerySchema>;

export const symbolSearchResponseSchema = z.object({ data: z.array(symbolMatchSchema) });
export type SymbolSearchResponse = z.infer<typeof symbolSearchResponseSchema>;

export const referenceKindSchema = z.enum([
  'call',
  'instantiate',
  'extends',
  'implements',
  'type_ref',
]);
export type ReferenceKind = z.infer<typeof referenceKindSchema>;

/**
 * How it was worked out what a name stands for, from most to least certain. Nothing is
 * inferred from types, so `name_match` is a guess: the one exported symbol of the
 * repository with that name.
 */
export const referenceResolutionSchema = z.enum([
  /** Followed through the file's imports to the symbol. */
  'import_resolved',
  /** Defined in the same file. */
  'same_file',
  /** Not imported and not defined in the file; exactly one exported symbol has the name. */
  'name_match',
  /** Leads to no symbol of the repository: a package, a built-in, or something unknown. */
  'unresolved',
]);
export type ReferenceResolution = z.infer<typeof referenceResolutionSchema>;

/**
 * One use of a name by a symbol, seen from one of its two ends. Among `callers` the other
 * end is the symbol that uses this one (`null`: the top level of `file`); among `callees`
 * it is the symbol the name leads to (`null`, with `file`, when it leads to none).
 */
export const symbolReferenceSchema = z.object({
  kind: referenceKindSchema,
  resolution: referenceResolutionSchema,
  /** The name as it is written at the use, e.g. `helper` or `lib.helper`. */
  name: z.string(),
  /** The line of the use, in the file of the symbol that uses the name. */
  line: z.number().int().positive(),
  symbol: symbolSummarySchema.nullable(),
  file: fileRefSchema.nullable(),
});
export type SymbolReference = z.infer<typeof symbolReferenceSchema>;

/** At most this many callers and this many callees come with a symbol. */
export const SYMBOL_REFERENCE_LIMIT = 100;

export const symbolDetailSchema = symbolMatchSchema.extend({
  docstring: z.string().nullable(),
  parent: symbolSummarySchema.nullable(),
  /** Direct members, in source order. */
  children: z.array(symbolSummarySchema),
  /** Uses of this symbol elsewhere, by file and line; the first `SYMBOL_REFERENCE_LIMIT`. */
  callers: z.array(symbolReferenceSchema),
  callerCount: z.number().int().nonnegative(),
  /** Names this symbol uses, by line; the first `SYMBOL_REFERENCE_LIMIT`. */
  callees: z.array(symbolReferenceSchema),
  calleeCount: z.number().int().nonnegative(),
});
export type SymbolDetail = z.infer<typeof symbolDetailSchema>;

export const symbolDetailResponseSchema = z.object({ data: symbolDetailSchema });
export type SymbolDetailResponse = z.infer<typeof symbolDetailResponseSchema>;

// ── Files ───────────────────────────────────────────────────────────────────

/** Where one chunk of a file begins and ends. The text itself comes with the content. */
export const chunkRangeSchema = z.object({
  id: z.uuid(),
  chunkType: chunkTypeSchema,
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  symbolId: z.uuid().nullable(),
  tokenEstimate: z.number().int().nonnegative(),
});
export type ChunkRange = z.infer<typeof chunkRangeSchema>;

export const fileDetailSchema = fileEntrySchema.omit({ type: true }).extend({
  /** Every symbol of the file in source order; nesting follows `parentSymbolId`. */
  symbols: z.array(symbolSummarySchema),
  chunks: z.array(chunkRangeSchema),
});
export type FileDetail = z.infer<typeof fileDetailSchema>;

export const fileDetailResponseSchema = z.object({ data: fileDetailSchema });
export type FileDetailResponse = z.infer<typeof fileDetailResponseSchema>;

/**
 * A file's text as it was indexed: line endings normalised to `\n`, and anything that
 * looked like a credential replaced with `[REDACTED]`.
 */
export const fileContentSchema = z.object({
  fileId: z.uuid(),
  path: z.string(),
  language: z.string().nullable(),
  lineCount: z.number().int().nonnegative(),
  content: z.string(),
});
export type FileContent = z.infer<typeof fileContentSchema>;

export const fileContentResponseSchema = z.object({ data: fileContentSchema });
export type FileContentResponse = z.infer<typeof fileContentResponseSchema>;
