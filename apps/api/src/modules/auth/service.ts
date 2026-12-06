import { returnToSchema, type CurrentUser, type LoginErrorCode } from '@codeatlas/shared';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import { constantTimeEqual, randomToken, sha256Base64Url, sha256Hex } from '../../lib/crypto.js';
import type { Db } from '../../lib/db.js';
import { AppError, serviceUnavailable } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { Redis } from '../../lib/redis.js';
import { OAuthRejectedError, type GithubModule } from '../github/index.js';

/** A sign-in must be completed within this time of being started. */
export const LOGIN_TTL_SECONDS = 10 * 60;

const CALLBACK_PATH = '/api/v1/auth/github/callback';
const DEFAULT_RETURN_TO = '/';

/** What is remembered between the redirect to GitHub and the callback. */
const pendingLoginSchema = z.object({
  codeVerifier: z.string(),
  returnTo: z.string(),
  /** SHA-256 of the value in the browser's pre-login cookie. */
  bindingHash: z.string(),
});

type PendingLogin = z.infer<typeof pendingLoginSchema>;

/** A sign-in that failed in a way the user can be told about with a fixed code. */
export class LoginError extends Error {
  readonly code: LoginErrorCode;

  constructor(code: LoginErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LoginError';
    this.code = code;
  }
}

/**
 * Returns `value` if it is a safe path inside the web app, otherwise the home page.
 * Besides the shape check, the path is resolved the way a browser would resolve it and
 * must still land on the web origin.
 */
export function safeReturnTo(value: string | undefined, webOrigin: string): string {
  const parsed = returnToSchema.safeParse(value);
  if (!parsed.success) {
    return DEFAULT_RETURN_TO;
  }
  try {
    const resolved = new URL(parsed.data, webOrigin);
    if (resolved.origin !== webOrigin) {
      return DEFAULT_RETURN_TO;
    }
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return DEFAULT_RETURN_TO;
  }
}

function pendingKey(state: string): string {
  return `oauth:state:${sha256Hex(state)}`;
}

export interface AuthServiceDependencies {
  env: Pick<Env, 'WEB_ORIGIN'>;
  db: Db;
  redis: Redis;
  logger: Logger;
  github: GithubModule;
}

export interface AuthService {
  /** Origin of the web app, normalized (no trailing slash). */
  readonly webOrigin: string;
  /**
   * Begins a sign-in. Returns the GitHub URL to redirect to and the value for the
   * pre-login cookie that ties the attempt to this browser.
   */
  startLogin(returnTo: string | undefined): Promise<{ redirectUrl: string; binding: string }>;
  /** Forgets a pending sign-in, for example after the user declined on GitHub. */
  cancelLogin(state: string): Promise<void>;
  /**
   * Finishes a sign-in: checks `state` against the stored attempt and the pre-login cookie,
   * exchanges the code, and creates or updates the user. Throws `LoginError`.
   */
  completeLogin(params: {
    state: string;
    code: string;
    binding: string | undefined;
  }): Promise<{ userId: string; returnTo: string }>;
  getCurrentUser(userId: string): Promise<CurrentUser | null>;
}

export function createAuthService(deps: AuthServiceDependencies): AuthService {
  const { db, redis, logger, github } = deps;
  const webOrigin = new URL(deps.env.WEB_ORIGIN).origin;
  // The browser reaches the API through the web origin (Vite proxy in development, reverse
  // proxy in production), so the callback registered with GitHub is on that origin too.
  const redirectUri = `${webOrigin}${CALLBACK_PATH}`;

  /** Reads and deletes the pending sign-in in one step, so a `state` works only once. */
  async function takePendingLogin(state: string): Promise<PendingLogin | null> {
    let raw: string | null;
    try {
      raw = await redis.getdel(pendingKey(state));
    } catch (error) {
      throw serviceUnavailable('Sign-in is temporarily unavailable', error);
    }
    if (raw === null) {
      return null;
    }
    try {
      return pendingLoginSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  return {
    webOrigin,

    async startLogin(returnTo) {
      const state = randomToken(32);
      const binding = randomToken(32);
      // PKCE: GitHub gets only the hash now and the verifier at the code exchange, so an
      // intercepted authorization code is useless without what is stored here.
      const codeVerifier = randomToken(32);

      const pending: PendingLogin = {
        codeVerifier,
        returnTo: safeReturnTo(returnTo, webOrigin),
        bindingHash: sha256Hex(binding),
      };
      try {
        await redis.set(pendingKey(state), JSON.stringify(pending), 'EX', LOGIN_TTL_SECONDS);
      } catch (error) {
        throw serviceUnavailable('Sign-in is temporarily unavailable', error);
      }

      return {
        redirectUrl: github.authorizeUrl({
          state,
          codeChallenge: sha256Base64Url(codeVerifier),
          redirectUri,
        }),
        binding,
      };
    },

    async cancelLogin(state) {
      await takePendingLogin(state);
    },

    async completeLogin({ state, code, binding }) {
      const pending = await takePendingLogin(state);
      if (pending === null) {
        throw new LoginError('invalid_state', 'Unknown, expired or already used state');
      }
      // The attempt must finish in the browser that started it. Without this check an
      // attacker could hand a victim a callback link and sign them in to the attacker's account.
      if (binding === undefined || !constantTimeEqual(sha256Hex(binding), pending.bindingHash)) {
        throw new LoginError('invalid_state', 'Sign-in was not started in this browser');
      }

      let exchanged: Awaited<ReturnType<GithubModule['exchangeCode']>>;
      try {
        exchanged = await github.exchangeCode({
          code,
          codeVerifier: pending.codeVerifier,
          redirectUri,
        });
      } catch (error) {
        if (error instanceof OAuthRejectedError) {
          // The reason is GitHub's error code (never a token); it tells the operator whether
          // the code was bad or the app credentials are misconfigured.
          logger.warn({ reason: error.reason }, 'GitHub rejected the authorization code');
          throw new LoginError('login_failed', 'GitHub rejected the authorization code', {
            cause: error,
          });
        }
        if (error instanceof AppError && error.code === 'GITHUB_UNAVAILABLE') {
          throw new LoginError('github_unavailable', 'GitHub could not be reached', {
            cause: error,
          });
        }
        throw error;
      }

      const { profile, credentials } = exchanged;
      const now = new Date();
      const details = {
        login: profile.login,
        name: profile.name,
        avatarUrl: profile.avatarUrl,
        lastLoginAt: now,
      };

      // User and credentials are written together: a user row never exists without the
      // credentials from the sign-in that created or last updated it.
      const userId = await db.$transaction(async (tx) => {
        const user = await tx.user.upsert({
          where: { githubUserId: profile.githubUserId },
          create: { githubUserId: profile.githubUserId, ...details },
          update: details,
          select: { id: true },
        });
        await github.saveCredentials(tx, user.id, credentials);
        return user.id;
      });

      logger.info({ userId }, 'user signed in');
      return { userId, returnTo: pending.returnTo };
    },

    async getCurrentUser(userId) {
      return db.user.findUnique({
        where: { id: userId },
        select: { id: true, login: true, name: true, avatarUrl: true },
      });
    },
  };
}
