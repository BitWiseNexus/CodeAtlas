import type { TokenCipher } from '../../lib/crypto.js';
import type { DbClient } from '../../lib/db.js';
import type { TokenGrant } from './oauth.js';

/** Encryption contexts: a sealed access token cannot be decrypted as a refresh token. */
const ACCESS_CONTEXT = 'github:access_token';
const REFRESH_CONTEXT = 'github:refresh_token';

/**
 * A user's GitHub tokens in encrypted form. This is the only shape in which tokens may
 * leave the `github` module, and the shape stored in `github_credentials`.
 */
export interface SealedCredentials {
  accessTokenEnc: Uint8Array;
  accessTokenExpiresAt: Date | null;
  refreshTokenEnc: Uint8Array | null;
  refreshTokenExpiresAt: Date | null;
  keyVersion: number;
}

export function sealGrant(cipher: TokenCipher, grant: TokenGrant): SealedCredentials {
  const access = cipher.encrypt(grant.accessToken, ACCESS_CONTEXT);
  const refresh =
    grant.refreshToken === null ? null : cipher.encrypt(grant.refreshToken, REFRESH_CONTEXT);

  return {
    accessTokenEnc: access.data,
    accessTokenExpiresAt: grant.accessTokenExpiresAt,
    refreshTokenEnc: refresh?.data ?? null,
    refreshTokenExpiresAt: grant.refreshTokenExpiresAt,
    keyVersion: access.keyVersion,
  };
}

export function openAccessToken(cipher: TokenCipher, sealed: SealedCredentials): string {
  return cipher.decrypt(
    { data: sealed.accessTokenEnc, keyVersion: sealed.keyVersion },
    ACCESS_CONTEXT,
  );
}

export function openRefreshToken(cipher: TokenCipher, sealed: SealedCredentials): string | null {
  if (sealed.refreshTokenEnc === null) {
    return null;
  }
  return cipher.decrypt(
    { data: sealed.refreshTokenEnc, keyVersion: sealed.keyVersion },
    REFRESH_CONTEXT,
  );
}

/** Stores (or replaces) a user's credentials. Accepts a transaction handle. */
export async function saveCredentials(
  db: DbClient,
  userId: string,
  sealed: SealedCredentials,
): Promise<void> {
  const data = {
    // Copied into fresh arrays: Prisma's `Bytes` wants a plain `Uint8Array`, not a Buffer view.
    accessTokenEnc: new Uint8Array(sealed.accessTokenEnc),
    accessTokenExpiresAt: sealed.accessTokenExpiresAt,
    refreshTokenEnc:
      sealed.refreshTokenEnc === null ? null : new Uint8Array(sealed.refreshTokenEnc),
    refreshTokenExpiresAt: sealed.refreshTokenExpiresAt,
    keyVersion: sealed.keyVersion,
  };
  await db.githubCredential.upsert({
    where: { userId },
    create: { userId, ...data },
    update: data,
  });
}

export async function loadCredentials(
  db: DbClient,
  userId: string,
): Promise<SealedCredentials | null> {
  return db.githubCredential.findUnique({
    where: { userId },
    select: {
      accessTokenEnc: true,
      accessTokenExpiresAt: true,
      refreshTokenEnc: true,
      refreshTokenExpiresAt: true,
      keyVersion: true,
    },
  });
}

export async function deleteCredentials(db: DbClient, userId: string): Promise<void> {
  await db.githubCredential.deleteMany({ where: { userId } });
}
