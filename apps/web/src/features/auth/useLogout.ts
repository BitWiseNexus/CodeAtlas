import { useMutation, useQueryClient } from '@tanstack/react-query';
import { currentUserQueryKey, logout } from '../../lib/api/auth';

/**
 * Signs the user out. On success the cached user becomes `null` (which sends guarded pages
 * to the login page) and everything else in the cache is dropped, so nothing loaded for
 * this user can be shown to the next person using the browser.
 */
export function useLogout() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: logout,
    onSuccess: () => {
      queryClient.setQueryData(currentUserQueryKey, null);
      queryClient.removeQueries({
        predicate: (query) => query.queryKey[0] !== currentUserQueryKey[0],
      });
    },
  });
}
