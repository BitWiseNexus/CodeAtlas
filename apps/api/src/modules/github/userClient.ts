import { Octokit } from '@octokit/rest';
import { DecryptionError, randomToken, type TokenCipher } from '../../lib/crypto.js';
import type { Db } from '../../lib/db.js';
import { githubReauthRequired, githubUnavailable, serviceUnavailable } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { Redis } from '../../lib/redis.js';
import {
  deleteCredentials,
  loadCredentials,
  openAccessToken,
  openRefreshToken,
  saveCredentials,
  sealGrant,
  type SealedCredentials,
} from './credentials.js';
import { OAuthRejectedError, type OAuthClient } from './oauth.js';

/** Refresh a little before the real expiry so a token never expires mid-request. */
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

/** How long one refresh may hold the lock. Longer than the token request timeout. */
const LOCK_TTL_MS = 20_000;
/** How long a request waits for another process's refresh before giving up. */
const LOCK_WAIT_MS = 15_000;
const LOCK_POLL_MS = 100;

/** Deletes the lock only if this caller still owns it. */
const RELEASE_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

function isFresh(sealed: SealedCredentials, now: number): boolean {
  return (
    sealed.accessTokenExpiresAt === null ||
    sealed.accessTokenExpiresAt.getTime() - EXPIRY_MARGIN_MS > now
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** No single GitHub API request may take longer than this. */
const REQUEST_TIMEOUT_MS = 10_000;

/** Wraps `fetch` so every request is abandoned after `REQUEST_TIMEOUT_MS`. */
function withTimeout(fetchImpl: typeof fetch): typeof fetch {
  return (input, init) => {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return fetchImpl(input, { ...init, signal });
  };
}

/**
 * Builds an Octokit client for a user or installation token. Requests time out, and the
 * client's warnings go to the application log instead of the console.
 */
export function createOctokit(token: string, fetchImpl: typeof fetch, logger: Logger): Octokit {
  return new Octokit({
    auth: token,
    userAgent: 'codeatlas',
    request: { fetch: withTimeout(fetchImpl) },
    log: {
      debug: () => undefined,
      info: () => undefined,
      warn: (message: string) => {
        logger.warn({ source: 'octokit' }, message);
      },
      error: (message: string) => {
        logger.error({ source: 'octokit' }, message);
      },
    },
  });
}

export interface UserClientDependencies {
  db: Db;
  redis: Redis;
  logger: Logger;
  cipher: TokenCipher;
  oauth: OAuthClient;
  fetch: typeof fetch;
}

/**
 * Returns a function that builds an Octokit client acting as the given user.
 *
 * The stored token is decrypted here, at the moment of use, and handed only to Octokit.
 * If it is about to expire it is refreshed first. GitHub refresh tokens are single use, so
 * the refresh runs under a per-user Redis lock: when several requests (in this or another
 * process) find the token expired at once, one refreshes and the others wait for its result.
 *
 * Throws `GITHUB_REAUTH_REQUIRED` when the user has no usable credentials and has to sign
 * in again, `GITHUB_UNAVAILABLE` when GitHub cannot be reached, and `SERVICE_UNAVAILABLE`
 * when Redis is down (refreshing without the lock could destroy the credentials).
 */
export function createUserClientFactory(deps: UserClientDependencies) {
  const { db, redis, logger, cipher, oauth } = deps;

  async function forgetCredentials(userId: string, reason: string): Promise<never> {
    await deleteCredentials(db, userId);
    logger.info({ userId, reason }, 'GitHub credentials cleared; user must sign in again');
    throw githubReauthRequired();
  }

  async function refreshNow(userId: string, sealed: SealedCredentials): Promise<SealedCredentials> {
    const refreshExpired =
      sealed.refreshTokenExpiresAt !== null && sealed.refreshTokenExpiresAt.getTime() <= Date.now();

    let refreshToken: string | null;
    try {
      refreshToken = openRefreshToken(cipher, sealed);
    } catch (error) {
      if (error instanceof DecryptionError) {
        return forgetCredentials(userId, 'refresh token could not be decrypted');
      }
      throw error;
    }

    if (refreshToken === null || refreshExpired) {
      return forgetCredentials(userId, 'access token expired and no usable refresh token');
    }

    try {
      const renewed = sealGrant(cipher, await oauth.refresh(refreshToken));
      await saveCredentials(db, userId, renewed);
      logger.info({ userId }, 'GitHub access token refreshed');
      return renewed;
    } catch (error) {
      if (error instanceof OAuthRejectedError) {
        if (error.reason === 'bad_refresh_token') {
          return forgetCredentials(userId, 'GitHub rejected the refresh token');
        }
        // Anything else (for example wrong client credentials) is a problem on our side.
        // The user's refresh token may still be valid, so keep it.
        logger.error({ userId, reason: error.reason }, 'GitHub token refresh was rejected');
        throw githubUnavailable(error);
      }
      throw error;
    }
  }

  async function refreshUnderLock(userId: string): Promise<SealedCredentials> {
    const lockKey = `lock:github-refresh:${userId}`;
    const owner = randomToken(16);
    const deadline = Date.now() + LOCK_WAIT_MS;

    for (;;) {
      let acquired: boolean;
      try {
        acquired = (await redis.set(lockKey, owner, 'PX', LOCK_TTL_MS, 'NX')) === 'OK';
      } catch (error) {
        throw serviceUnavailable('GitHub access is temporarily unavailable', error);
      }

      // Read again in both cases: whoever held the lock before may already have refreshed.
      const current = await loadCredentials(db, userId);
      if (current === null) {
        if (acquired) {
          await releaseLock(lockKey, owner);
        }
        throw githubReauthRequired();
      }

      if (acquired) {
        try {
          return isFresh(current, Date.now()) ? current : await refreshNow(userId, current);
        } finally {
          await releaseLock(lockKey, owner);
        }
      }

      if (isFresh(current, Date.now())) {
        return current;
      }
      if (Date.now() >= deadline) {
        throw githubUnavailable(new Error('Timed out waiting for a GitHub token refresh'));
      }
      await sleep(LOCK_POLL_MS);
    }
  }

  async function releaseLock(lockKey: string, owner: string): Promise<void> {
    try {
      await redis.eval(RELEASE_LOCK_SCRIPT, 1, lockKey, owner);
    } catch {
      // The lock expires on its own; failing to release it only delays the next refresh.
    }
  }

  return async function getUserOctokit(userId: string): Promise<Octokit> {
    let sealed = await loadCredentials(db, userId);
    if (sealed === null) {
      throw githubReauthRequired();
    }

    if (!isFresh(sealed, Date.now())) {
      sealed = await refreshUnderLock(userId);
    }

    let token: string;
    try {
      token = openAccessToken(cipher, sealed);
    } catch (error) {
      if (error instanceof DecryptionError) {
        return forgetCredentials(userId, 'access token could not be decrypted');
      }
      throw error;
    }

    return createOctokit(token, deps.fetch, logger);
  };
}
