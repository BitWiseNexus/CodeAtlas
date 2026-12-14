/**
 * Impact analysis: which files may be affected when some files change, and why. The
 * answer is worked out from the stored import graph; a model can add an account of it,
 * and nothing depends on that.
 */
import { z } from 'zod';
import { fileRefSchema, referenceKindSchema } from './code.js';
import { fileImportSchema, MAX_DEPENDENTS_DEPTH } from './graph.js';

/** Most files that can be asked about at once. */
export const IMPACT_MAX_PATHS = 50;
/** How many imports away from a changed file the answer may reach. */
export const IMPACT_MAX_DEPTH = MAX_DEPENDENTS_DEPTH;
export const IMPACT_DEFAULT_DEPTH = 3;
/** At most this many affected files are listed, the nearest first. */
export const IMPACT_FILE_LIMIT = 500;
/** At most this many directories are listed, those with the most affected files first. */
export const IMPACT_MODULE_LIMIT = 100;
/** At most this many used names are listed for one file. */
export const IMPACT_USES_LIMIT = 12;
/** At most this many files get a note of their own in an explanation. */
export const IMPACT_NOTES_LIMIT = 8;

/** PostgreSQL cannot store a null byte in text, so one can never match anything. */
const NULL_BYTE = String.fromCharCode(0);

/**
 * A file relative to the repository root. Slashes in front of it are ignored. It may not
 * contain a `..` segment or a null byte.
 */
export const impactPathSchema = z
  .string()
  .max(1024)
  .refine((value) => !value.includes(NULL_BYTE), 'must not contain a null byte')
  .refine((value) => !value.split('/').includes('..'), 'must not contain ".." segments')
  .transform((value) => value.replace(/^\/+/, ''))
  .refine((value) => value !== '', 'must name a file');

export const impactBodySchema = z.strictObject({
  /** The files that change. Paths that are not files of the index are reported back. */
  paths: z.array(impactPathSchema).min(1).max(IMPACT_MAX_PATHS),
  maxDepth: z.number().int().min(1).max(IMPACT_MAX_DEPTH).default(IMPACT_DEFAULT_DEPTH),
  /** Also ask a model for an account of the result. */
  explain: z.boolean().default(false),
});
export type ImpactBody = z.infer<typeof impactBodySchema>;
/** The body as a client writes it: `maxDepth` and `explain` may be left out. */
export type ImpactRequest = z.input<typeof impactBodySchema>;

/** A name a file uses that leads to a symbol of the file it imports. */
export const impactUseSchema = z.object({
  /** The symbol's name where it is defined. */
  name: z.string(),
  kind: referenceKindSchema,
});
export type ImpactUse = z.infer<typeof impactUseSchema>;

export const affectedFileSchema = z.object({
  file: fileRefSchema,
  /** Imports between this file and the nearest changed file: 1 imports it directly. */
  distance: z.number().int().positive(),
  /** The directory the file is in; empty for the repository root. */
  module: z.string(),
  /**
   * Why the file is here: an import of it that leads one step nearer to a changed file.
   * `via.file` is a changed file, or another affected file with a smaller distance, so
   * following `via` from file to file ends at a changed file after `distance` steps.
   */
  via: fileImportSchema,
  /** Other files this one imports that are just as near to a changed file. */
  otherRoutes: z.number().int().nonnegative(),
  /**
   * The symbols of `via.file` this file uses, as far as the index could tell; at most
   * `IMPACT_USES_LIMIT`. Empty does not mean unused: only uses that could be followed
   * to a symbol are known.
   */
  uses: z.array(impactUseSchema),
  /** How many such symbols there are. */
  useCount: z.number().int().nonnegative(),
});
export type AffectedFile = z.infer<typeof affectedFileSchema>;

export const impactDistanceCountSchema = z.object({
  distance: z.number().int().positive(),
  files: z.number().int().positive(),
});

export const impactModuleSchema = z.object({
  /** A directory; empty for the repository root. */
  path: z.string(),
  /** Affected files in it. */
  files: z.number().int().positive(),
  /** The smallest distance among them. */
  nearest: z.number().int().positive(),
});
export type ImpactModule = z.infer<typeof impactModuleSchema>;

/**
 * Whether there is an account by a model, and if not, why:
 *
 * - `not_requested`: none was asked for.
 * - `generated`: `summary` and `notes` hold it.
 * - `not_needed`: nothing is affected, so nothing was asked.
 * - `no_ai`: this server has no AI key.
 * - `no_consent`: the repository is private and AI processing was not agreed to.
 * - `quota_exhausted`: the AI quota is used up for now.
 * - `invalid_output`: the model's answers did not fit the result.
 * - `unavailable`: the AI service could not be reached.
 */
export const impactExplanationStatusSchema = z.enum([
  'not_requested',
  'generated',
  'not_needed',
  'no_ai',
  'no_consent',
  'quota_exhausted',
  'invalid_output',
  'unavailable',
]);
export type ImpactExplanationStatus = z.infer<typeof impactExplanationStatusSchema>;

export const impactExplanationSchema = z.object({
  status: impactExplanationStatusSchema,
  /** Plain text by a model; set when `generated`. */
  summary: z.string().nullable(),
  /** What the model said about single files; each is a changed or a listed affected file. */
  notes: z.array(z.object({ fileId: z.uuid(), note: z.string() })),
  model: z.string().nullable(),
});
export type ImpactExplanation = z.infer<typeof impactExplanationSchema>;

export const impactSchema = z.object({
  /** The commit of the index the answer was worked out from. */
  commitSha: z.string(),
  maxDepth: z.number().int().positive(),
  /** The files asked about that the index has, by path. */
  changed: z.array(fileRefSchema),
  /** The paths asked about that are not files of the index, as given. */
  unknownPaths: z.array(z.string()),
  /** By distance, then by path. A changed file is never among them. */
  affected: z.array(affectedFileSchema),
  /** How many files are affected within `maxDepth`; more than are listed when `truncated`. */
  affectedCount: z.number().int().nonnegative(),
  /** All affected files counted by distance, the nearest first. */
  distances: z.array(impactDistanceCountSchema),
  /** All affected files counted by directory, the fullest first; at most `IMPACT_MODULE_LIMIT`. */
  modules: z.array(impactModuleSchema),
  /** More than `IMPACT_FILE_LIMIT` files are affected; the farthest were left out of `affected`. */
  truncated: z.boolean(),
  explanation: impactExplanationSchema,
});
export type Impact = z.infer<typeof impactSchema>;

export const impactResponseSchema = z.object({ data: impactSchema });
export type ImpactResponse = z.infer<typeof impactResponseSchema>;

/** The directory a file is in; empty for a file in the repository root. */
export function impactModuleOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

/**
 * The imports that lead from an affected file to a changed one: the file's own `via`,
 * then that of the file it leads to, and so on. Shorter than the file's distance only
 * if `affected` does not hold the whole way, which an answer of the API never does.
 */
export function impactChain(
  file: AffectedFile,
  affected: ReadonlyMap<string, AffectedFile>,
): AffectedFile['via'][] {
  const chain = [file.via];
  let next = affected.get(file.via.file.id);
  while (next !== undefined && chain.length < file.distance) {
    chain.push(next.via);
    next = affected.get(next.via.file.id);
  }
  return chain;
}
