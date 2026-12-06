import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { DecryptionError, type TokenCipher } from '../../lib/crypto.js';
import { githubUnavailable } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { Redis } from '../../lib/redis.js';

/**
 * Authentication as the GitHub App itself and as one of its installations.
 * Verified against docs.github.com on 2026-12-06: the app signs a JWT with RS256 whose
 * `iss` is the client ID (recommended over the numeric app ID), `iat` 60 seconds in the past
 * and `exp` at most 10 minutes ahead; `POST /app/installations/{id}/access_tokens` answers
 * `201` with `token` and `expires_at`, and the token lasts one hour. GitHub is rolling out a
 * longer token format, so nothing here assumes a token length.
 */
const GITHUB_API = 'https://api.github.com';
const REQUEST_TIMEOUT_MS = 10_000;

/** Back-dated to tolerate a clock that runs slightly ahead of GitHub's. */
const JWT_BACKDATE_SECONDS = 60;
/** Nine minutes from now: under GitHub's ten-minute maximum with room for clock drift. */
const JWT_LIFETIME_SECONDS = 9 * 60;
/** A cached JWT is reused only while it has at least this long left. */
const JWT_REUSE_MARGIN_SECONDS = 2 * 60;

/** A cached installation token is dropped this long before GitHub would expire it. */
const TOKEN_CACHE_MARGIN_MS = 5 * 60 * 1000;
/** Encryption context: a cached installation token cannot be decrypted as anything else. */
const TOKEN_CONTEXT = 'github:installation_token';

/** GitHub no longer knows the installation: the app was uninstalled from that account. */
export class InstallationNotFoundError extends Error {
  constructor() {
    super('The GitHub App installation no longer exists');
    this.name = 'InstallationNotFoundError';
  }
}

const installationTokenSchema = z.object({
  token: z.string().min(1),
  expires_at: z.iso.datetime({ offset: true }),
});

/** What is kept in Redis: the token encrypted, never in plaintext. */
const cachedTokenSchema = z.object({
  keyVersion: z.number().int(),
  data: z.base64(),
});

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function cacheKey(installationId: bigint): string {
  return `github:installation-token:${installationId.toString()}`;
}

export interface AppAuthDependencies {
  /** The app's client ID, used as the JWT issuer. */
  clientId: string;
  /** The app's private key: a PEM file, base64-encoded. */
  privateKeyBase64: string;
  redis: Redis;
  cipher: TokenCipher;
  logger: Logger;
  fetch: typeof fetch;
}

export interface AppAuth {
  /**
   * A token that acts as the given installation (read-only, limited to the repositories the
   * installation covers). Minted on demand and cached, encrypted, in Redis for a little
   * less than its one-hour life; it is never written to the database.
   *
   * Throws `InstallationNotFoundError` if the app is no longer installed there, and
   * `GITHUB_UNAVAILABLE` if GitHub cannot be reached or rejects the app's credentials.
   */
  installationToken(installationId: bigint): Promise<string>;
}

export function createAppAuth(deps: AppAuthDependencies): AppAuth {
  const { clientId, redis, cipher, logger } = deps;
  const privateKey: KeyObject = createPrivateKey(
    Buffer.from(deps.privateKeyBase64, 'base64').toString('utf8'),
  );

  let cachedJwt: { value: string; expiresAt: number } | null = null;

  /** A short-lived JWT that identifies the app. Reused until it is close to expiring. */
  function appJwt(): string {
    const now = Math.floor(Date.now() / 1000);
    if (cachedJwt !== null && cachedJwt.expiresAt - now > JWT_REUSE_MARGIN_SECONDS) {
      return cachedJwt.value;
    }

    const expiresAt = now + JWT_LIFETIME_SECONDS;
    const signingInput = [
      base64UrlJson({ alg: 'RS256', typ: 'JWT' }),
      base64UrlJson({ iat: now - JWT_BACKDATE_SECONDS, exp: expiresAt, iss: clientId }),
    ].join('.');
    const signature = sign('RSA-SHA256', Buffer.from(signingInput), privateKey);

    cachedJwt = { value: `${signingInput}.${signature.toString('base64url')}`, expiresAt };
    return cachedJwt.value;
  }

  async function readCache(installationId: bigint): Promise<string | null> {
    let raw: string | null;
    try {
      raw = await redis.get(cacheKey(installationId));
    } catch {
      // The cache is an optimization; without Redis a token is simply minted each time.
      return null;
    }
    if (raw === null) {
      return null;
    }
    try {
      const cached = cachedTokenSchema.parse(JSON.parse(raw));
      return cipher.decrypt(
        { data: Buffer.from(cached.data, 'base64'), keyVersion: cached.keyVersion },
        TOKEN_CONTEXT,
      );
    } catch (error) {
      if (error instanceof DecryptionError || error instanceof z.ZodError) {
        return null;
      }
      if (error instanceof SyntaxError) {
        return null;
      }
      throw error;
    }
  }

  async function writeCache(installationId: bigint, token: string, expiresAt: Date): Promise<void> {
    const ttlMs = expiresAt.getTime() - Date.now() - TOKEN_CACHE_MARGIN_MS;
    if (ttlMs <= 0) {
      return;
    }
    const sealed = cipher.encrypt(token, TOKEN_CONTEXT);
    const value = JSON.stringify({
      keyVersion: sealed.keyVersion,
      data: sealed.data.toString('base64'),
    });
    try {
      await redis.set(cacheKey(installationId), value, 'PX', ttlMs);
    } catch (error) {
      logger.warn(
        { reason: error instanceof Error ? error.message : 'unknown' },
        'Could not cache the GitHub installation token',
      );
    }
  }

  async function mint(installationId: bigint): Promise<{ token: string; expiresAt: Date }> {
    let status: number;
    let payload: unknown;
    try {
      const response = await deps.fetch(
        `${GITHUB_API}/app/installations/${installationId.toString()}/access_tokens`,
        {
          method: 'POST',
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${appJwt()}`,
            'User-Agent': 'codeatlas',
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
      status = response.status;
      payload = status === 201 ? await response.json() : null;
    } catch (error) {
      throw githubUnavailable(
        new Error('Could not reach GitHub to create an installation token', { cause: error }),
      );
    }

    if (status === 404) {
      throw new InstallationNotFoundError();
    }
    if (status === 401) {
      // The JWT was refused: wrong client ID, wrong private key, or a badly wrong clock.
      logger.error(
        'GitHub rejected the app credentials; check GITHUB_APP_CLIENT_ID, GITHUB_APP_PRIVATE_KEY and the system clock',
      );
    }

    const parsed = installationTokenSchema.safeParse(payload);
    if (status !== 201 || !parsed.success) {
      throw githubUnavailable(
        new Error(`GitHub did not issue an installation token (HTTP ${String(status)})`),
      );
    }
    return { token: parsed.data.token, expiresAt: new Date(parsed.data.expires_at) };
  }

  return {
    async installationToken(installationId) {
      const cached = await readCache(installationId);
      if (cached !== null) {
        return cached;
      }

      // Two requests may mint at the same moment. That is harmless: both tokens are valid,
      // and the later write simply replaces the cached one.
      const { token, expiresAt } = await mint(installationId);
      await writeCache(installationId, token, expiresAt);
      logger.debug(
        { installationId: installationId.toString() },
        'GitHub installation token minted',
      );
      return token;
    },
  };
}
