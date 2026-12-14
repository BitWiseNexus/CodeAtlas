import { useMutation, useQuery } from '@tanstack/react-query';
import { fetchImpact, impactQueryKey, type ImpactSelection } from '../../lib/api/impact';

/** The impact of the chosen files. Asked for only when at least one file is chosen. */
export function useImpact(repositoryId: string, selection: ImpactSelection, enabled: boolean) {
  return useQuery({
    queryKey: impactQueryKey(repositoryId, selection),
    queryFn: ({ signal }) => fetchImpact(repositoryId, selection, { signal }),
    enabled: enabled && selection.paths.length > 0,
  });
}

/**
 * Asks for the same analysis again with an account by an AI model. Kept apart from the
 * analysis itself, so that an account is only ever asked for by pressing a button.
 */
export function useExplainImpact(repositoryId: string) {
  return useMutation({
    mutationFn: (selection: ImpactSelection) =>
      fetchImpact(repositoryId, selection, { explain: true }),
  });
}
