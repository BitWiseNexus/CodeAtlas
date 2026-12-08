import { isActiveRun, type IndexRun, type IndexRunType, type Repository } from '@codeatlas/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiClientError } from '../../lib/api/client';
import {
  fetchIndexRun,
  fetchIndexRuns,
  indexRunQueryKey,
  indexRunsQueryKey,
  startIndexRun,
} from '../../lib/api/indexing';
import {
  fetchRepository,
  repositoriesQueryKey,
  repositoryQueryKey,
} from '../../lib/api/repositories';

/** How often the server is asked while a run is under way. */
export const RUN_POLL_INTERVAL_MS = 2000;

/** How often it is asked while a run only waits for the AI quota, which can take hours. */
export const WAITING_POLL_INTERVAL_MS = 30_000;

/** The pause between two looks at a run: short while it works, long while it waits. */
export function runPollInterval(run: IndexRun | null | undefined): number {
  return run?.waitingUntil != null ? WAITING_POLL_INTERVAL_MS : RUN_POLL_INTERVAL_MS;
}

/** Whether something is happening to the repository that the page should keep watching. */
export function isBeingIndexed(repository: Repository): boolean {
  return (
    repository.status === 'indexing' ||
    (repository.latestRun !== null && isActiveRun(repository.latestRun))
  );
}

/** One connected repository, refreshed every two seconds while it is being indexed. */
export function useRepository(repositoryId: string) {
  return useQuery({
    queryKey: repositoryQueryKey(repositoryId),
    queryFn: ({ signal }) => fetchRepository(repositoryId, signal),
    refetchInterval: (query) =>
      query.state.data !== undefined && isBeingIndexed(query.state.data)
        ? runPollInterval(query.state.data.latestRun)
        : false,
  });
}

interface RunQueryOptions {
  /** Off while the repository cannot be read (access revoked): the API would refuse. */
  enabled: boolean;
  /** Keep refreshing: the repository is known to be indexing. */
  watch: boolean;
  /** The pause between refreshes while watching; see `runPollInterval`. */
  intervalMs?: number;
}

/** The repository's recent runs. Keeps refreshing until none of them is active any more. */
export function useIndexRuns(
  repositoryId: string,
  { enabled, watch, intervalMs = RUN_POLL_INTERVAL_MS }: RunQueryOptions,
) {
  return useQuery({
    queryKey: indexRunsQueryKey(repositoryId),
    queryFn: ({ signal }) => fetchIndexRuns(repositoryId, signal),
    enabled,
    refetchInterval: (query) =>
      watch || (query.state.data?.some(isActiveRun) ?? false) ? intervalMs : false,
  });
}

/**
 * One run with its file summary. Keeps refreshing until it has itself seen the run end,
 * so the last answer it holds is the final one.
 */
export function useIndexRun(
  repositoryId: string,
  runId: string | null,
  { enabled, watch, intervalMs = RUN_POLL_INTERVAL_MS }: RunQueryOptions,
) {
  return useQuery({
    queryKey: indexRunQueryKey(repositoryId, runId ?? 'none'),
    queryFn: ({ signal }) => fetchIndexRun(repositoryId, runId ?? '', signal),
    enabled: enabled && runId !== null,
    refetchInterval: (query) =>
      watch || (query.state.data !== undefined && isActiveRun(query.state.data))
        ? intervalMs
        : false,
  });
}

/** Starts (or joins) an index run of the given kind and puts it on screen at once. */
export function useStartIndexRun(repositoryId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (mode: IndexRunType) => startIndexRun(repositoryId, mode),
    onSuccess: (run) => {
      queryClient.setQueryData<Repository>(repositoryQueryKey(repositoryId), (current) =>
        current === undefined ? current : { ...current, latestRun: run },
      );
      // Access may just have been restored, and the history has a new entry.
      void queryClient.invalidateQueries({ queryKey: repositoryQueryKey(repositoryId) });
      void queryClient.invalidateQueries({ queryKey: repositoriesQueryKey });
    },
    onError: (error) => {
      // The API has just marked the repository as no longer readable; show that state.
      if (error instanceof ApiClientError && error.code === 'REPOSITORY_ACCESS_REVOKED') {
        void queryClient.invalidateQueries({ queryKey: repositoryQueryKey(repositoryId) });
        void queryClient.invalidateQueries({ queryKey: repositoriesQueryKey });
      }
    },
  });
}
