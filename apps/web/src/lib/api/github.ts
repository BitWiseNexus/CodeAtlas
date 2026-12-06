import {
  connectableRepositoriesResponseSchema,
  githubInstallationsResponseSchema,
  type ConnectableRepositoriesResponse,
  type GithubInstallationsResponse,
} from '@codeatlas/shared';
import { apiClient, parseResponse } from './client';

/** Cache key prefix for everything read from GitHub on the user's behalf. */
export const githubQueryKey = ['github'] as const;
export const installationsQueryKey = [...githubQueryKey, 'installations'] as const;

export function installationRepositoriesQueryKey(
  installationId: string,
  search: { q: string; page: number },
) {
  return [...installationsQueryKey, installationId, 'repositories', search] as const;
}

/** The GitHub App installations the user can use, and the link that installs the app. */
export async function fetchInstallations(
  signal?: AbortSignal,
): Promise<GithubInstallationsResponse['data']> {
  const response = await apiClient.get<unknown>('/github/installations', signal ? { signal } : {});
  return parseResponse(githubInstallationsResponseSchema, response).data;
}

/**
 * One page of the repositories an installation grants. `q` filters by name; an empty
 * string means no filter.
 */
export async function fetchInstallationRepositories(
  installationId: string,
  search: { q: string; page: number },
  signal?: AbortSignal,
): Promise<ConnectableRepositoriesResponse> {
  const q = search.q.trim();
  const response = await apiClient.get<unknown>(
    `/github/installations/${encodeURIComponent(installationId)}/repositories`,
    {
      params: { page: search.page, ...(q === '' ? {} : { q }) },
      ...(signal ? { signal } : {}),
    },
  );
  return parseResponse(connectableRepositoriesResponseSchema, response);
}
