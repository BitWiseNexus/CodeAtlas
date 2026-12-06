import { useQuery } from '@tanstack/react-query';
import { currentUserQueryKey, fetchCurrentUser } from '../../lib/api/auth';

/** The signed-in user (`null` when signed out). Shared by every component through the cache. */
export function useCurrentUser() {
  return useQuery({
    queryKey: currentUserQueryKey,
    queryFn: ({ signal }) => fetchCurrentUser(signal),
    // The user rarely changes; a 401 from any other request resets this immediately.
    staleTime: 5 * 60_000,
  });
}
