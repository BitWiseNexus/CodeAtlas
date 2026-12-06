import { z } from 'zod';
import { githubUnavailable } from '../../lib/errors.js';

/**
 * GitHub's OAuth endpoints for a GitHub App's user authorization (web application) flow.
 * Verified against docs.github.com on 2026-12-06: PKCE with `S256` is supported, user
 * access tokens last 8 hours and refresh tokens 6 months when token expiration is enabled
 * (the default), and using a refresh token invalidates it and the old access token.
 */
const AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';

const REQUEST_TIMEOUT_MS = 10_000;

/** Plaintext tokens as issued by GitHub. They must not leave the `github` module. */
export interface TokenGrant {
  accessToken: string;
  /** `null` when the app is configured to issue tokens that do not expire. */
  accessTokenExpiresAt: Date | null;
  refreshToken: string | null;
  refreshTokenExpiresAt: Date | null;
}

/**
 * GitHub answered, and refused: the code or refresh token is invalid, expired or already
 * used, or the app credentials are wrong. `reason` is GitHub's error code
 * (`bad_verification_code`, `bad_refresh_token`, `incorrect_client_credentials`, ...).
 */
export class OAuthRejectedError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`GitHub rejected the token request: ${reason}`);
    this.name = 'OAuthRejectedError';
    this.reason = reason;
  }
}

const tokenSuccessSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive().optional(),
  refresh_token: z.string().min(1).optional(),
  refresh_token_expires_in: z.number().int().positive().optional(),
});

/** GitHub reports token errors in the body, with an `error` code, often with HTTP 200. */
const tokenErrorSchema = z.object({
  error: z.string().min(1).max(100),
});

export interface OAuthClientOptions {
  clientId: string;
  clientSecret: string;
  fetch: typeof fetch;
}

export interface OAuthClient {
  /** The GitHub page that asks the user to authorize the app. */
  authorizeUrl(params: { state: string; codeChallenge: string; redirectUri: string }): string;
  exchangeCode(params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<TokenGrant>;
  refresh(refreshToken: string): Promise<TokenGrant>;
}

export function createOAuthClient(options: OAuthClientOptions): OAuthClient {
  const { clientId, clientSecret } = options;

  /**
   * Calls the token endpoint. Throws `OAuthRejectedError` when GitHub refuses the request
   * and `GITHUB_UNAVAILABLE` when it cannot be reached or answers with something else.
   * Nothing from the request or response body is put into an error message.
   */
  async function requestToken(body: Record<string, string>): Promise<TokenGrant> {
    const requestedAt = Date.now();

    let status: number;
    let payload: unknown;
    try {
      const response = await options.fetch(TOKEN_URL, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, ...body }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      status = response.status;
      payload = await response.json();
    } catch (error) {
      throw githubUnavailable(error);
    }

    const rejected = tokenErrorSchema.safeParse(payload);
    if (rejected.success) {
      throw new OAuthRejectedError(rejected.data.error);
    }

    const granted = tokenSuccessSchema.safeParse(payload);
    if (status !== 200 || !granted.success) {
      throw githubUnavailable(
        new Error(`Unexpected response from the GitHub token endpoint (HTTP ${String(status)})`),
      );
    }

    const { access_token, expires_in, refresh_token, refresh_token_expires_in } = granted.data;
    return {
      accessToken: access_token,
      accessTokenExpiresAt:
        expires_in === undefined ? null : new Date(requestedAt + expires_in * 1000),
      refreshToken: refresh_token ?? null,
      refreshTokenExpiresAt:
        refresh_token_expires_in === undefined
          ? null
          : new Date(requestedAt + refresh_token_expires_in * 1000),
    };
  }

  return {
    authorizeUrl({ state, codeChallenge, redirectUri }) {
      const url = new URL(AUTHORIZE_URL);
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('state', state);
      url.searchParams.set('code_challenge', codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      return url.toString();
    },

    exchangeCode({ code, codeVerifier, redirectUri }) {
      return requestToken({ code, code_verifier: codeVerifier, redirect_uri: redirectUri });
    },

    refresh(refreshToken) {
      return requestToken({ grant_type: 'refresh_token', refresh_token: refreshToken });
    },
  };
}
