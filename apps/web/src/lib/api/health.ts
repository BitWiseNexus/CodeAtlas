import { healthResponseSchema, type Health } from '@codeatlas/shared';
import { ApiClientError, apiClient } from './client';

/** Calls the API liveness endpoint and validates the response. */
export async function fetchHealth(signal?: AbortSignal): Promise<Health> {
  const response = await apiClient.get<unknown>('/health', signal ? { signal } : {});

  const parsed = healthResponseSchema.safeParse(response.data);
  if (!parsed.success) {
    throw new ApiClientError(
      'UNEXPECTED_RESPONSE',
      'The API returned an unexpected response. The web app and API may be out of sync.',
      { status: response.status },
    );
  }
  return parsed.data.data;
}
