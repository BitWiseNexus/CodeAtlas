import { QueryClient } from '@tanstack/react-query';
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
  return new QueryClient({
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
}
