import { healthResponseSchema, type Health } from '@codeatlas/shared';

/** Calls the API liveness endpoint through the Vite proxy and validates the response. */
export async function fetchHealth(signal?: AbortSignal): Promise<Health> {
  const response = await fetch('/api/v1/health', {
    headers: { Accept: 'application/json' },
    ...(signal ? { signal } : {}),
  });

  if (!response.ok) {
    throw new Error(`The API responded with status ${String(response.status)}.`);
  }

  const body: unknown = await response.json();
  return healthResponseSchema.parse(body).data;
}
