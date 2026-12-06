import { currentUserResponseSchema, type CurrentUser } from '@codeatlas/shared';
import { ApiClientError, apiClient } from './client';

/** Cache key of the signed-in user. `null` in the cache means "known to be signed out". */
export const currentUserQueryKey = ['auth', 'me'] as const;

/**
 * Loads the signed-in user. Resolves to `null` when nobody is signed in, so being signed
 * out is an ordinary state rather than an error; real failures still reject.
 */
export async function fetchCurrentUser(signal?: AbortSignal): Promise<CurrentUser | null> {
  let response;
  try {
    response = await apiClient.get<unknown>('/auth/me', signal ? { signal } : {});
  } catch (error) {
    if (error instanceof ApiClientError && error.code === 'UNAUTHENTICATED') {
      return null;
    }
    throw error;
  }

  const parsed = currentUserResponseSchema.safeParse(response.data);
  if (!parsed.success) {
    throw new ApiClientError(
      'UNEXPECTED_RESPONSE',
      'The API returned an unexpected response. The web app and API may be out of sync.',
      { status: response.status },
    );
  }
  return parsed.data.data;
}

/** Ends the session on the server. */
export async function logout(): Promise<void> {
  await apiClient.post('/auth/logout');
}

/**
 * Address that starts the GitHub sign-in. It is a full page navigation (the API answers
 * with a redirect to github.com), so use it as a link target, not with the API client.
 */
export function loginUrl(returnTo?: string): string {
  const base = '/api/v1/auth/github/login';
  return returnTo === undefined ? base : `${base}?returnTo=${encodeURIComponent(returnTo)}`;
}
