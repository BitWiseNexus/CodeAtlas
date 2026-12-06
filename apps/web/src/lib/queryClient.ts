import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import { currentUserQueryKey } from './api/auth';
import { ApiClientError } from './api/client';

/** Client errors (4xx) will fail the same way again, so only other failures are retried. */
function shouldRetry(failureCount: number, error: unknown): boolean {
  if (
    error instanceof ApiClientError &&
    error.status !== null &&
    error.status >= 400 &&
    error.status < 500
  ) {
    return false;
  }
  return failureCount < 1;
}

export function createQueryClient(): QueryClient {
  /**
   * Any request answered with `UNAUTHENTICATED` means the session has ended (expired, or
   * signed out in another tab). Marking the cached user as signed out makes every guarded
   * page redirect to the login page, wherever the failing request came from.
   */
  function handleError(error: unknown): void {
    if (error instanceof ApiClientError && error.code === 'UNAUTHENTICATED') {
      queryClient.setQueryData(currentUserQueryKey, null);
    }
  }

  const queryClient: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError: handleError }),
    mutationCache: new MutationCache({ onError: handleError }),
    defaultOptions: {
      queries: {
        retry: shouldRetry,
        staleTime: 30_000,
        refetchOnWindowFocus: false,
      },
      mutations: {
        retry: false,
      },
    },
  });

  return queryClient;
}
