import type { SearchBody } from '@codeatlas/shared';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  aiUsageQueryKey,
  codeSearchQueryKey,
  fetchAiUsage,
  searchCode,
} from '../../lib/api/search';

/**
 * The results of a search. Idle until something was asked (`body` is `null`); keeps the
 * last results on screen while the next ones load.
 */
export function useCodeSearch(repositoryId: string, body: SearchBody | null) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: codeSearchQueryKey(repositoryId, body),
    queryFn: async ({ signal }) => {
      if (body === null) {
        throw new Error('Nothing was asked');
      }
      const result = await searchCode(repositoryId, body, signal);
      // A search by meaning has just used a request of the quota.
      void queryClient.invalidateQueries({ queryKey: aiUsageQueryKey });
      return result;
    },
    enabled: body !== null,
    placeholderData: keepPreviousData,
  });
}

/** Today's AI usage of the server. */
export function useAiUsage() {
  return useQuery({
    queryKey: aiUsageQueryKey,
    queryFn: ({ signal }) => fetchAiUsage(signal),
  });
}
