import {
  indexRunDetailResponseSchema,
  indexRunResponseSchema,
  indexRunsResponseSchema,
  type IndexRun,
  type IndexRunDetail,
} from '@codeatlas/shared';
import { apiClient, parseResponse } from './client';
import { repositoryQueryKey } from './repositories';

/** How many runs the history shows. */
export const RUN_HISTORY_LIMIT = 10;

/** Cache key of a repository's recent index runs. */
export function indexRunsQueryKey(repositoryId: string) {
  return [...repositoryQueryKey(repositoryId), 'index-runs'] as const;
}

/** Cache key of one index run with its file summary. */
export function indexRunQueryKey(repositoryId: string, runId: string) {
  return [...indexRunsQueryKey(repositoryId), runId] as const;
}

function runsPath(repositoryId: string): string {
  return `/repositories/${encodeURIComponent(repositoryId)}/index-runs`;
}

/** The repository's most recent index runs, newest first. */
export async function fetchIndexRuns(
  repositoryId: string,
  signal?: AbortSignal,
): Promise<IndexRun[]> {
  const response = await apiClient.get<unknown>(runsPath(repositoryId), {
    params: { limit: RUN_HISTORY_LIMIT },
    ...(signal ? { signal } : {}),
  });
  return parseResponse(indexRunsResponseSchema, response).data;
}

/** One run, with how many files it accepted and how many it left out, by reason. */
export async function fetchIndexRun(
  repositoryId: string,
  runId: string,
  signal?: AbortSignal,
): Promise<IndexRunDetail> {
  const response = await apiClient.get<unknown>(
    `${runsPath(repositoryId)}/${encodeURIComponent(runId)}`,
    signal ? { signal } : {},
  );
  return parseResponse(indexRunDetailResponseSchema, response).data;
}

/**
 * Starts indexing the repository. If a run is already under way the API returns that run
 * instead of starting another. Rejects with `REPOSITORY_ACCESS_REVOKED` when GitHub no
 * longer lets the user read the repository.
 */
export async function startIndexRun(repositoryId: string): Promise<IndexRun> {
  const response = await apiClient.post<unknown>(runsPath(repositoryId), { mode: 'full' });
  return parseResponse(indexRunResponseSchema, response).data;
}
