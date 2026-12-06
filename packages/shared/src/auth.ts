import { z } from 'zod';

/** The signed-in user, as returned by `GET /auth/me`. */
export const currentUserSchema = z.object({
  id: z.uuid(),
  login: z.string(),
  name: z.string().nullable(),
  avatarUrl: z.string().nullable(),
});

export type CurrentUser = z.infer<typeof currentUserSchema>;

export const currentUserResponseSchema = z.object({
  data: currentUserSchema,
});

export type CurrentUserResponse = z.infer<typeof currentUserResponseSchema>;

/**
 * Reasons a GitHub sign-in can fail. The API redirects the browser to
 * `/login?error=<code>`; the web app turns the code into a message.
 */
export const loginErrorCodeSchema = z.enum([
  /** The user declined the authorization on GitHub. */
  'access_denied',
  /** The sign-in attempt expired, was already used, or did not start in this browser. */
  'invalid_state',
  /** GitHub could not be reached or answered unexpectedly. */
  'github_unavailable',
  /** Anything else. Details are in the API log only. */
  'login_failed',
]);

export type LoginErrorCode = z.infer<typeof loginErrorCodeSchema>;

const RETURN_TO_MAX_LENGTH = 512;

/** ASCII control characters, which browsers strip or reinterpret inside URLs. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * A path inside the web app to return to after signing in, e.g. `/repos/123?tab=files`.
 *
 * It must be a plain absolute path. Anything a browser could read as another site is
 * rejected: full URLs, protocol-relative `//host`, and backslash variants such as `/\host`.
 * API paths are rejected too, so a sign-in can never end on a raw JSON response.
 */
export const returnToSchema = z
  .string()
  .max(RETURN_TO_MAX_LENGTH)
  .refine(
    (value) =>
      value.startsWith('/') &&
      !value.startsWith('//') &&
      !value.includes('\\') &&
      !hasControlCharacter(value) &&
      !value.startsWith('/api/') &&
      value !== '/api',
    'must be a path inside the web app',
  );
