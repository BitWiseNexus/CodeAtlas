import {
  analysisRunResponseSchema,
  analysisRunsResponseSchema,
  architectureDataSchema,
  artifactResponseSchema,
  artifactsResponseSchema,
  dependencyGraphResponseSchema,
  selectArchitectureShape,
  type AnalysisRun,
  type ArchitectureData,
  type ArchitectureShape,
  type Artifact,
  type DependencyGraph,
} from '@codeatlas/shared';
import { ApiClientError, apiClient, parseResponse } from './client';
import { repositoryQueryKey } from './repositories';

/** Everything cached about a repository's architecture diagrams lives under this key. */
export function architectureQueryKey(repositoryId: string) {
  return [...repositoryQueryKey(repositoryId), 'architecture'] as const;
}

/** Cache key of the stored diagram of one directory; the root is the empty path. */
export function storedDiagramQueryKey(repositoryId: string, pathPrefix: string) {
  return [...architectureQueryKey(repositoryId), 'stored', pathPrefix] as const;
}

/** Cache key of the diagram of one directory drawn from the dependency graph alone. */
export function liveDiagramQueryKey(repositoryId: string, pathPrefix: string) {
  return [...architectureQueryKey(repositoryId), 'live', pathPrefix] as const;
}

/** Cache key of the repository's most recent architecture run. */
export function latestArchitectureRunQueryKey(repositoryId: string) {
  return [...architectureQueryKey(repositoryId), 'latest-run'] as const;
}

function basePath(repositoryId: string): string {
  return `/repositories/${encodeURIComponent(repositoryId)}`;
}

/** A stored diagram: the artifact with its Mermaid text, and its data, checked. */
export interface StoredDiagram {
  artifact: Artifact;
  data: ArchitectureData;
}

/**
 * The stored architecture diagram of `pathPrefix` (empty: the whole repository), or
 * `null` when none has been drawn yet.
 */
export async function fetchStoredDiagram(
  repositoryId: string,
  pathPrefix: string,
  signal?: AbortSignal,
): Promise<StoredDiagram | null> {
  const list = await apiClient.get<unknown>(`${basePath(repositoryId)}/artifacts`, {
    params: { type: 'architecture_diagram', scopeKey: pathPrefix },
    ...(signal ? { signal } : {}),
  });
  const summary = parseResponse(artifactsResponseSchema, list).data[0];
  if (summary === undefined) {
    return null;
  }

  const response = await apiClient.get<unknown>(
    `${basePath(repositoryId)}/artifacts/${encodeURIComponent(summary.id)}`,
    signal ? { signal } : {},
  );
  const artifact = parseResponse(artifactResponseSchema, response).data;
  const data = architectureDataSchema.safeParse(artifact.data);
  if (!data.success) {
    throw new ApiClientError(
      'UNEXPECTED_RESPONSE',
      'The CodeAtlas API returned a diagram this page cannot read.',
      { status: response.status },
    );
  }
  return { artifact, data: data.data };
}

async function fetchDirectoryGraph(
  repositoryId: string,
  pathPrefix: string,
  depth: number,
  signal?: AbortSignal,
): Promise<DependencyGraph> {
  const response = await apiClient.get<unknown>(`${basePath(repositoryId)}/graph`, {
    params: { level: 'directory', depth, ...(pathPrefix === '' ? {} : { pathPrefix }) },
    ...(signal ? { signal } : {}),
  });
  return parseResponse(dependencyGraphResponseSchema, response).data;
}

/**
 * The directories and imports of `pathPrefix` as a diagram shows them, worked out from
 * the dependency graph by the same rule the stored diagrams follow. It asks for the
 * graph one grouping depth at a time, up to four times. No AI is involved.
 */
export function fetchLiveShape(
  repositoryId: string,
  pathPrefix: string,
  signal?: AbortSignal,
): Promise<ArchitectureShape> {
  return selectArchitectureShape((depth) =>
    fetchDirectoryGraph(repositoryId, pathPrefix, depth, signal),
  );
}

/** The repository's most recent architecture run, or `null` if there has been none. */
export async function fetchLatestArchitectureRun(
  repositoryId: string,
  signal?: AbortSignal,
): Promise<AnalysisRun | null> {
  const response = await apiClient.get<unknown>(`${basePath(repositoryId)}/analyses`, {
    params: { type: 'architecture', limit: 1 },
    ...(signal ? { signal } : {}),
  });
  return parseResponse(analysisRunsResponseSchema, response).data[0] ?? null;
}

/**
 * Starts drawing the diagram of `pathPrefix` (empty: the whole repository). If that
 * diagram is already being drawn the API returns the run under way. Rejects with
 * `CONFLICT` while a diagram of another directory is being drawn.
 */
export async function startArchitectureRun(
  repositoryId: string,
  pathPrefix: string,
): Promise<AnalysisRun> {
  const response = await apiClient.post<unknown>(`${basePath(repositoryId)}/analyses`, {
    type: 'architecture',
    ...(pathPrefix === '' ? {} : { scope: { pathPrefix } }),
  });
  return parseResponse(analysisRunResponseSchema, response).data;
}
