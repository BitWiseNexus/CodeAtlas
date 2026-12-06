import {
  repositoriesResponseSchema,
  repositoryResponseSchema,
  type ConnectRepositoryBody,
  type Repository,
  type UpdateRepositoryBody,
} from '@codeatlas/shared';
import { apiClient, parseResponse } from './client';

/** Cache key of the signed-in user's connected repositories. */
export const repositoriesQueryKey = ['repositories'] as const;

/** Cache key of one connected repository; everything cached about it lives under this key. */
export function repositoryQueryKey(repositoryId: string) {
  return ['repository', repositoryId] as const;
}

/** One connected repository. Rejects with `NOT_FOUND` if it is not the user's. */
export async function fetchRepository(
  repositoryId: string,
  signal?: AbortSignal,
): Promise<Repository> {
  const response = await apiClient.get<unknown>(
    `/repositories/${encodeURIComponent(repositoryId)}`,
    signal ? { signal } : {},
  );
  return parseResponse(repositoryResponseSchema, response).data;
}

export async function fetchRepositories(signal?: AbortSignal): Promise<Repository[]> {
  const response = await apiClient.get<unknown>('/repositories', signal ? { signal } : {});
  return parseResponse(repositoriesResponseSchema, response).data;
}

/**
 * Connects a repository, named either by installation and GitHub ID or by its address.
 * Rejects with `CONFLICT` if it is already connected and `NOT_FOUND` if GitHub does not
 * let the user see it.
 */
export async function connectRepository(body: ConnectRepositoryBody): Promise<Repository> {
  const response = await apiClient.post<unknown>('/repositories', body);
  return parseResponse(repositoryResponseSchema, response).data;
}

export async function updateRepository(
  repositoryId: string,
  body: UpdateRepositoryBody,
): Promise<Repository> {
  const response = await apiClient.patch<unknown>(
    `/repositories/${encodeURIComponent(repositoryId)}`,
    body,
  );
  return parseResponse(repositoryResponseSchema, response).data;
}

/** Disconnects a repository and deletes what CodeAtlas stored about it. */
export async function disconnectRepository(repositoryId: string): Promise<void> {
  await apiClient.delete(`/repositories/${encodeURIComponent(repositoryId)}`);
}
