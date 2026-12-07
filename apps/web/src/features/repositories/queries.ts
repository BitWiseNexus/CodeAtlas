import type { Repository, UpdateRepositoryBody } from '@codeatlas/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  fetchInstallationRepositories,
  fetchInstallations,
  installationRepositoriesQueryKey,
  installationsQueryKey,
} from '../../lib/api/github';
import {
  connectRepository,
  disconnectRepository,
  fetchRepositories,
  repositoriesQueryKey,
  repositoryQueryKey,
  updateRepository,
} from '../../lib/api/repositories';
import { isBeingIndexed, RUN_POLL_INTERVAL_MS } from '../indexing/queries';

/**
 * The signed-in user's connected repositories. Refreshed every two seconds while any of
 * them is being indexed, so progress shows without reloading the page.
 */
export function useRepositories() {
  return useQuery({
    queryKey: repositoriesQueryKey,
    queryFn: ({ signal }) => fetchRepositories(signal),
    refetchInterval: (query) =>
      (query.state.data?.some(isBeingIndexed) ?? false) ? RUN_POLL_INTERVAL_MS : false,
  });
}

/** GitHub App installations the user can pick repositories from. */
export function useInstallations() {
  return useQuery({
    queryKey: installationsQueryKey,
    queryFn: ({ signal }) => fetchInstallations(signal),
    // The user may have just installed the app in another tab; do not serve an old answer.
    staleTime: 0,
  });
}

/** One page of an installation's repositories. Disabled until an installation is chosen. */
export function useInstallationRepositories(
  installationId: string | null,
  search: { q: string; page: number },
) {
  return useQuery({
    queryKey: installationRepositoriesQueryKey(installationId ?? 'none', search),
    queryFn: ({ signal }) => fetchInstallationRepositories(installationId ?? '', search, signal),
    enabled: installationId !== null,
    // Keep the current page on screen while the next one loads.
    placeholderData: keepPreviousData,
    staleTime: 0,
  });
}

export function useConnectRepository() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: connectRepository,
    onSuccess: (repository) => {
      queryClient.setQueryData<Repository[]>(repositoriesQueryKey, (current) =>
        current === undefined ? current : [repository, ...current],
      );
      // The installation lists mark connected repositories, so they are out of date too.
      void queryClient.invalidateQueries({ queryKey: repositoriesQueryKey });
      void queryClient.invalidateQueries({ queryKey: installationsQueryKey });
    },
  });
}

export function useUpdateRepository() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ repositoryId, body }: { repositoryId: string; body: UpdateRepositoryBody }) =>
      updateRepository(repositoryId, body),
    onSuccess: (repository) => {
      queryClient.setQueryData<Repository[]>(repositoriesQueryKey, (current) =>
        current?.map((item) => (item.id === repository.id ? repository : item)),
      );
      // The repository's own pages (chat, for one) read it from its own key.
      queryClient.setQueryData(repositoryQueryKey(repository.id), repository);
    },
  });
}

export function useDisconnectRepository() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: disconnectRepository,
    onSuccess: (_result, repositoryId) => {
      queryClient.setQueryData<Repository[]>(repositoriesQueryKey, (current) =>
        current?.filter((item) => item.id !== repositoryId),
      );
      void queryClient.invalidateQueries({ queryKey: installationsQueryKey });
    },
  });
}
