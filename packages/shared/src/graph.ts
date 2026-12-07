import { z } from 'zod';
import { directoryPathSchema, fileRefSchema } from './code.js';

export const dependencyKindSchema = z.enum(['import', 'require', 'dynamic_import', 'reexport']);
export type DependencyKind = z.infer<typeof dependencyKindSchema>;

// ── What a file imports ─────────────────────────────────────────────────────

/** What several import statements that lead to the same place have in common. */
const importSummarySchema = z.object({
  /** The module names as written, e.g. `./util` and `@/lib/util`. */
  specifiers: z.array(z.string()),
  kinds: z.array(dependencyKindSchema),
  /**
   * The names taken, as written: `name`, `name as local`, `default as local`,
   * `* as local`, or `*`. Empty for an import that takes none.
   */
  importedNames: z.array(z.string()),
  /** The line of the first of them. */
  line: z.number().int().positive(),
});

export const fileImportSchema = importSummarySchema.extend({ file: fileRefSchema });
export type FileImport = z.infer<typeof fileImportSchema>;

export const packageImportSchema = importSummarySchema.extend({
  /** The package, e.g. `react`, `@scope/name` or `node:fs`. */
  name: z.string(),
});
export type PackageImport = z.infer<typeof packageImportSchema>;

/** An import that should lead to a file of the repository and leads to none. */
export const unresolvedImportSchema = importSummarySchema
  .omit({ specifiers: true })
  .extend({ specifier: z.string() });
export type UnresolvedImport = z.infer<typeof unresolvedImportSchema>;

export const fileDependenciesSchema = z.object({
  fileId: z.uuid(),
  /** Files of the repository, by path. */
  files: z.array(fileImportSchema),
  /** Packages from outside the repository, by name. */
  packages: z.array(packageImportSchema),
  unresolved: z.array(unresolvedImportSchema),
});
export type FileDependencies = z.infer<typeof fileDependenciesSchema>;

export const fileDependenciesResponseSchema = z.object({ data: fileDependenciesSchema });
export type FileDependenciesResponse = z.infer<typeof fileDependenciesResponseSchema>;

// ── What imports a file ─────────────────────────────────────────────────────

export const MAX_DEPENDENTS_DEPTH = 5;
/** At most this many dependents are returned, the nearest first. */
export const DEPENDENTS_LIMIT = 500;

/** `depth` 1 is the files that import the file; 2 adds the files that import those; and so on. */
export const fileDependentsQuerySchema = z.strictObject({
  depth: z.coerce.number().int().min(1).max(MAX_DEPENDENTS_DEPTH).default(1),
});
export type FileDependentsQuery = z.infer<typeof fileDependentsQuerySchema>;

export const fileDependentSchema = z.object({
  file: fileRefSchema,
  /** Imports between the two files, on the shortest way: 1 imports the file itself. */
  distance: z.number().int().positive(),
});
export type FileDependent = z.infer<typeof fileDependentSchema>;

export const fileDependentsSchema = z.object({
  fileId: z.uuid(),
  depth: z.number().int().positive(),
  /** By distance, then by path. The file itself is never among them. */
  files: z.array(fileDependentSchema),
  /** There are more than `DEPENDENTS_LIMIT`; the farthest were left out. */
  truncated: z.boolean(),
});
export type FileDependents = z.infer<typeof fileDependentsSchema>;

export const fileDependentsResponseSchema = z.object({ data: fileDependentsSchema });
export type FileDependentsResponse = z.infer<typeof fileDependentsResponseSchema>;

// ── The graph of a repository ───────────────────────────────────────────────

export const graphLevelSchema = z.enum(['file', 'directory']);
export type GraphLevel = z.infer<typeof graphLevelSchema>;

/** At most this many nodes are returned: the ones with the most imports to and from others. */
export const GRAPH_NODE_LIMIT = 200;
/** At most this many edges are returned, the heaviest first. */
export const GRAPH_EDGE_LIMIT = 2000;

/**
 * `pathPrefix` narrows the graph to one directory. At the `directory` level, `depth` says
 * how many levels below it the files are grouped by (1: its direct subdirectories); at the
 * `file` level it has no meaning.
 */
export const graphQuerySchema = z.strictObject({
  level: graphLevelSchema.default('directory'),
  pathPrefix: directoryPathSchema,
  depth: z.coerce.number().int().min(1).max(10).default(1),
});
export type GraphQuery = z.infer<typeof graphQuerySchema>;

export const graphNodeSchema = z.object({
  /** The node's path: unique within one answer, and what edges refer to. */
  id: z.string(),
  type: graphLevelSchema,
  /** A file's or a directory's path; empty for the root directory. */
  path: z.string(),
  /** Set for a file. */
  fileId: z.uuid().nullable(),
  language: z.string().nullable(),
  /** Files the node stands for: 1 for a file. */
  fileCount: z.number().int().positive(),
  /** Import statements that lead from this node to other nodes, and from others to it. */
  outgoing: z.number().int().nonnegative(),
  incoming: z.number().int().nonnegative(),
});
export type GraphNode = z.infer<typeof graphNodeSchema>;

export const graphEdgeSchema = z.object({
  source: z.string(),
  target: z.string(),
  /** How many import statements the edge stands for. */
  weight: z.number().int().positive(),
});
export type GraphEdge = z.infer<typeof graphEdgeSchema>;

export const dependencyGraphSchema = z.object({
  level: graphLevelSchema,
  pathPrefix: z.string(),
  nodes: z.array(graphNodeSchema),
  /** Only edges between the nodes above. */
  edges: z.array(graphEdgeSchema),
  /** Nodes or edges were left out because there are more than the limits allow. */
  truncated: z.boolean(),
});
export type DependencyGraph = z.infer<typeof dependencyGraphSchema>;

export const dependencyGraphResponseSchema = z.object({ data: dependencyGraphSchema });
export type DependencyGraphResponse = z.infer<typeof dependencyGraphResponseSchema>;
