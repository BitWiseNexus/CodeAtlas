import {
  aiUsageResponseSchema,
  searchResponseSchema,
  type AiUsage,
  type SearchBody,
  type SearchResponse,
} from '@codeatlas/shared';
import { apiClient, parseResponse } from './client';
import { codeQueryKey } from './code';

/** How many results the search page asks for. */
export const CODE_SEARCH_LIMIT = 20;

/** Cache key of one search: the same question with the same filters is asked once. */
export function codeSearchQueryKey(repositoryId: string, body: SearchBody | null) {
  return [...codeQueryKey(repositoryId), 'search', body] as const;
}

/** Cache key of the AI usage of the server. It belongs to no repository. */
export const aiUsageQueryKey = ['ai-usage'] as const;

/**
 * Searches a repository's code. Sent as a `POST` so that what was typed never becomes part
 * of an address. The answer says in `meta.semantic` whether the search by meaning took
 * part. Rejects with `AI_ACK_REQUIRED`, `AI_QUOTA_EXHAUSTED`, `AI_UNAVAILABLE` or
 * `REPOSITORY_NOT_READY` when a search by meaning alone was asked for and is not possible.
 */
export async function searchCode(
  repositoryId: string,
  body: SearchBody,
  signal?: AbortSignal,
): Promise<SearchResponse> {
  const response = await apiClient.post<unknown>(
    `/repositories/${encodeURIComponent(repositoryId)}/search`,
    body,
    signal ? { signal } : {},
  );
  return parseResponse(searchResponseSchema, response);
}

/** How much of today's AI quota the server has used, per role. */
export async function fetchAiUsage(signal?: AbortSignal): Promise<AiUsage> {
  const response = await apiClient.get<unknown>('/usage', signal ? { signal } : {});
  return parseResponse(aiUsageResponseSchema, response).data;
}
