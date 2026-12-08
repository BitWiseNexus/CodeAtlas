import { z } from 'zod';
import { directoryPathSchema } from './code.js';
import { graphEdgeSchema } from './graph.js';
import { runStatusSchema } from './indexing.js';

// ── Analysis runs ───────────────────────────────────────────────────────────

/** Every kind of analysis the database knows. Phase 12 carries out `architecture` only. */
export const analysisTypeSchema = z.enum([
  'architecture',
  'findings_scan',
  'onboarding',
  'file_summaries',
  'pr_analysis',
]);
export type AnalysisType = z.infer<typeof analysisTypeSchema>;

/** The kinds a request may start; the others are started by CodeAtlas itself, later. */
export const requestableAnalysisTypeSchema = z.enum([
  'architecture',
  'findings_scan',
  'onboarding',
]);

export const analysisScopeSchema = z.object({
  /** A directory without slashes around it; empty for the whole repository. */
  pathPrefix: z.string(),
});
export type AnalysisScope = z.infer<typeof analysisScopeSchema>;

export const startAnalysisBodySchema = z.strictObject({
  type: requestableAnalysisTypeSchema,
  scope: z.strictObject({ pathPrefix: directoryPathSchema }).optional(),
});
export type StartAnalysisBody = z.infer<typeof startAnalysisBodySchema>;

/**
 * Why an analysis failed. The message that goes with it is written by CodeAtlas, never
 * copied from the AI service or from an exception.
 */
export const analysisErrorCodeSchema = z.enum([
  /** The repository has no index to analyse (any more). */
  'REPOSITORY_NOT_READY',
  'QUEUE_UNAVAILABLE',
  'INTERRUPTED',
  'INTERNAL_ERROR',
]);
export type AnalysisErrorCode = z.infer<typeof analysisErrorCodeSchema>;

export const analysisRunSchema = z.object({
  id: z.uuid(),
  type: analysisTypeSchema,
  /** Null for the whole repository. */
  scope: analysisScopeSchema.nullable(),
  status: runStatusSchema,
  progressDone: z.number().int().nonnegative(),
  progressTotal: z.number().int().nonnegative(),
  /** The indexed commit the analysis read; known once it has started. */
  commitSha: z.string().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  /** The artifact the run produced or refreshed; set once it has completed. */
  artifactId: z.uuid().nullable(),
  createdAt: z.iso.datetime(),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
});
export type AnalysisRun = z.infer<typeof analysisRunSchema>;

export const analysisRunResponseSchema = z.object({ data: analysisRunSchema });
export type AnalysisRunResponse = z.infer<typeof analysisRunResponseSchema>;

export const analysisRunsQuerySchema = z.strictObject({
  type: analysisTypeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  /** The `nextCursor` of the previous page. */
  cursor: z.uuid().optional(),
});
export type AnalysisRunsQuery = z.infer<typeof analysisRunsQuerySchema>;

export const analysisRunsResponseSchema = z.object({
  data: z.array(analysisRunSchema),
  meta: z.object({ nextCursor: z.uuid().nullable() }),
});
export type AnalysisRunsResponse = z.infer<typeof analysisRunsResponseSchema>;

// ── Artifacts ───────────────────────────────────────────────────────────────

export const artifactTypeSchema = z.enum([
  'architecture_diagram',
  'dependency_diagram',
  'onboarding_doc',
  'repo_overview',
  'module_summary',
]);
export type ArtifactType = z.infer<typeof artifactTypeSchema>;

export const artifactStatusSchema = z.enum(['generating', 'ready', 'failed', 'stale']);
export type ArtifactStatus = z.infer<typeof artifactStatusSchema>;

export const artifactFormatSchema = z.enum(['markdown', 'mermaid', 'json']);
export type ArtifactFormat = z.infer<typeof artifactFormatSchema>;

export const artifactSummarySchema = z.object({
  id: z.uuid(),
  type: artifactTypeSchema,
  /** The directory the artifact is about; empty for the whole repository. */
  scopeKey: z.string(),
  title: z.string(),
  format: artifactFormatSchema,
  status: artifactStatusSchema,
  /**
   * The repository has been indexed at another commit since the artifact was made.
   * Starting the analysis again reuses what is unchanged.
   */
  stale: z.boolean(),
  commitSha: z.string().nullable(),
  /** The model that wrote its text, if one did. */
  model: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type ArtifactSummary = z.infer<typeof artifactSummarySchema>;

export const artifactSchema = artifactSummarySchema.extend({
  content: z.string(),
  /** Structured data behind the content; for a diagram, `ArchitectureData`. */
  data: z.unknown().nullable(),
});
export type Artifact = z.infer<typeof artifactSchema>;

export const artifactsQuerySchema = z.strictObject({
  type: artifactTypeSchema.optional(),
  /** Only the artifact of this directory (empty: the whole repository). */
  scopeKey: z
    .string()
    .max(1024)
    .transform((value) => value.replace(/^\/+|\/+$/g, ''))
    .optional(),
});
export type ArtifactsQuery = z.infer<typeof artifactsQuerySchema>;

export const artifactsResponseSchema = z.object({ data: z.array(artifactSummarySchema) });
export type ArtifactsResponse = z.infer<typeof artifactsResponseSchema>;

export const artifactResponseSchema = z.object({ data: artifactSchema });
export type ArtifactResponse = z.infer<typeof artifactResponseSchema>;

// ── Architecture diagrams ───────────────────────────────────────────────────

/** At most this many directories are drawn: those with the most imports to and from others. */
export const ARCHITECTURE_NODE_LIMIT = 40;

/**
 * What became of the AI step that names the groups. Every outcome but `labelled` leaves
 * a diagram drawn from the import graph alone.
 *
 * - `not_needed`: fewer than two directories, nothing to name.
 * - `no_ai`: this server has no AI key.
 * - `no_consent`: a private repository whose owner has not agreed to AI processing.
 * - `quota_exhausted`: the AI quota did not allow the call.
 * - `invalid_output`: the model's answer did not fit the diagram, twice.
 * - `unavailable`: the AI service could not be reached or refused.
 */
export const labellingOutcomeSchema = z.enum([
  'labelled',
  'not_needed',
  'no_ai',
  'no_consent',
  'quota_exhausted',
  'invalid_output',
  'unavailable',
]);
export type LabellingOutcome = z.infer<typeof labellingOutcomeSchema>;

export const architectureNodeSchema = z.object({
  /** The node's name in the Mermaid text: `n` and its position in `nodes`. */
  key: z.string(),
  /** The directory's full path; empty for the repository root. */
  path: z.string(),
  /** What is drawn: the name the model gave with the path, or the path alone. */
  label: z.string(),
  /** The name the model gave the directory; null when unlabelled. */
  name: z.string().nullable(),
  description: z.string().nullable(),
  fileCount: z.number().int().positive(),
  incoming: z.number().int().nonnegative(),
  outgoing: z.number().int().nonnegative(),
});
export type ArchitectureNode = z.infer<typeof architectureNodeSchema>;

export const architectureGroupSchema = z.object({
  /** The group's name in the Mermaid text: `g` and its position in `groups`. */
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  /** Paths of the nodes in it; a node is in one group at most. */
  nodes: z.array(z.string()),
});
export type ArchitectureGroup = z.infer<typeof architectureGroupSchema>;

export const externalPackageSummarySchema = z.object({
  name: z.string(),
  /** Import statements that name the package. */
  imports: z.number().int().positive(),
  /** Files with at least one of them. */
  files: z.number().int().positive(),
});
export type ExternalPackageSummary = z.infer<typeof externalPackageSummarySchema>;

export const architectureDataSchema = z.object({
  pathPrefix: z.string(),
  /** How many directory levels below the prefix the files are grouped by. */
  depth: z.number().int().positive(),
  nodes: z.array(architectureNodeSchema),
  /** Between paths of `nodes`. */
  edges: z.array(graphEdgeSchema),
  groups: z.array(architectureGroupSchema),
  /** The packages from outside the repository used most. */
  externalPackages: z.array(externalPackageSummarySchema),
  /** Directories or imports were left out to keep the diagram readable. */
  truncated: z.boolean(),
  labelling: labellingOutcomeSchema,
  /** A short account of the architecture, written by the model; null when unlabelled. */
  narrative: z.string().nullable(),
});
export type ArchitectureData = z.infer<typeof architectureDataSchema>;
