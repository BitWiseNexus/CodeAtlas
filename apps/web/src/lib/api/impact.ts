import { impactResponseSchema, type Impact } from '@codeatlas/shared';
import { apiClient, parseResponse } from './client';
import { repositoryQueryKey } from './repositories';

/** What an impact analysis is asked: which files change, and how far to follow imports. */
export interface ImpactSelection {
  paths: readonly string[];
  maxDepth: number;
}

/**
 * Cache key of one impact analysis. The order the files were chosen in does not matter,
 * so it is not part of the key.
 */
export function impactQueryKey(repositoryId: string, selection: ImpactSelection) {
  return [
    ...repositoryQueryKey(repositoryId),
    'impact',
    { paths: [...selection.paths].sort(), maxDepth: selection.maxDepth },
  ] as const;
}

/**
 * The files that may be affected when the chosen files change, from the stored import
 * graph. With `explain`, the API also asks an AI model for an account of the result; the
 * answer says in `explanation.status` whether it got one. Sent as a `POST` because the
 * list of files does not fit an address; nothing is changed by it.
 */
export async function fetchImpact(
  repositoryId: string,
  selection: ImpactSelection,
  options: { explain?: boolean; signal?: AbortSignal } = {},
): Promise<Impact> {
  const response = await apiClient.post<unknown>(
    `/repositories/${encodeURIComponent(repositoryId)}/impact`,
    {
      paths: [...selection.paths],
      maxDepth: selection.maxDepth,
      explain: options.explain ?? false,
    },
    options.signal ? { signal: options.signal } : {},
  );
  return parseResponse(impactResponseSchema, response).data;
}
