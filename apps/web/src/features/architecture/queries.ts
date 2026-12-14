import { isActiveRun, type AnalysisRun } from '@codeatlas/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import {
  fetchLatestArchitectureRun,
  fetchLiveShape,
  fetchStoredDiagram,
  latestArchitectureRunQueryKey,
  liveDiagramQueryKey,
  startArchitectureRun,
  storedDiagramQueryKey,
} from '../../lib/api/architecture';
import { ApiClientError } from '../../lib/api/client';
import { repositoriesQueryKey, repositoryQueryKey } from '../../lib/api/repositories';
import { runDirectory } from './labels';

/** How often the server is asked while a diagram is being drawn. */
export const ARCHITECTURE_POLL_INTERVAL_MS = 2000;

/** The stored diagram of a directory; `null` when none has been drawn. */
export function useStoredDiagram(repositoryId: string, pathPrefix: string, enabled: boolean) {
  return useQuery({
    queryKey: storedDiagramQueryKey(repositoryId, pathPrefix),
    queryFn: ({ signal }) => fetchStoredDiagram(repositoryId, pathPrefix, signal),
    enabled,
  });
}

/** The shape of a directory's diagram, from the dependency graph alone. */
export function useLiveShape(repositoryId: string, pathPrefix: string, enabled: boolean) {
  return useQuery({
    queryKey: liveDiagramQueryKey(repositoryId, pathPrefix),
    queryFn: ({ signal }) => fetchLiveShape(repositoryId, pathPrefix, signal),
    enabled,
  });
}

/**
 * The repository's most recent architecture run, refreshed every two seconds while it is
 * queued or running. When a run seen under way completes, the stored diagram of its
 * directory is fetched again.
 */
export function useLatestArchitectureRun(repositoryId: string, enabled: boolean) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: latestArchitectureRunQueryKey(repositoryId),
    queryFn: ({ signal }) => fetchLatestArchitectureRun(repositoryId, signal),
    enabled,
    refetchInterval: (latest) =>
      isActiveRun(latest.state.data) ? ARCHITECTURE_POLL_INTERVAL_MS : false,
  });

  const run = query.data ?? null;
  const watching = useRef<string | null>(null);
  useEffect(() => {
    if (run === null) {
      return;
    }
    if (isActiveRun(run)) {
      watching.current = run.id;
      return;
    }
    if (watching.current === run.id) {
      watching.current = null;
      if (run.status === 'completed') {
        void queryClient.invalidateQueries({
          queryKey: storedDiagramQueryKey(repositoryId, runDirectory(run)),
        });
      }
    }
  }, [run, repositoryId, queryClient]);

  return query;
}

/** Starts (or joins) the drawing of a directory's diagram and puts the run on screen. */
export function useStartArchitectureRun(repositoryId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (pathPrefix: string) => startArchitectureRun(repositoryId, pathPrefix),
    onSuccess: (run) => {
      queryClient.setQueryData<AnalysisRun | null>(
        latestArchitectureRunQueryKey(repositoryId),
        run,
      );
    },
    onError: (error) => {
      if (!(error instanceof ApiClientError)) {
        return;
      }
      if (error.code === 'CONFLICT') {
        // Another diagram is being drawn: show which.
        void queryClient.invalidateQueries({
          queryKey: latestArchitectureRunQueryKey(repositoryId),
        });
      }
      if (error.code === 'REPOSITORY_ACCESS_REVOKED') {
        // The API has just marked the repository as no longer readable; show that state.
        void queryClient.invalidateQueries({ queryKey: repositoryQueryKey(repositoryId) });
        void queryClient.invalidateQueries({ queryKey: repositoriesQueryKey });
      }
    },
  });
}
