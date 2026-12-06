import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** An encrypted value together with the version of the key that produced it. */
export interface Sealed {
  /** `iv ‖ authTag ‖ ciphertext`. */
  data: Buffer;
  keyVersion: number;
}

/**
 * Thrown when a value cannot be decrypted: wrong key, unknown key version, or data that was
 * modified or truncated. The message never contains key material or plaintext.
 */
export class DecryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DecryptionError';
  }
}

export interface TokenCipher {
  /**
   * Encrypts with the current key. `context` names what the value is (for example
   * `github:access_token`); it is authenticated but not stored, so a value sealed for one
   * purpose cannot be decrypted as another.
   */
  encrypt(plaintext: string, context: string): Sealed;
  /** Decrypts with the key the value was sealed with. Throws `DecryptionError` on any failure. */
  decrypt(sealed: { data: Uint8Array; keyVersion: number }, context: string): string;
  /** Version new values are sealed with. Older versions stay readable until re-encrypted. */
  readonly currentVersion: number;
}

/**
 * AES-256-GCM encryption for secrets stored in the database.
 *
 * `keys` maps a version number to a 32-byte key. Keeping old versions in the map lets
 * existing rows be read after a rotation; new writes always use `currentVersion`.
 */
export function createTokenCipher(
  keys: ReadonlyMap<number, Buffer>,
  currentVersion: number,
): TokenCipher {
  for (const [version, key] of keys) {
    if (key.length !== KEY_BYTES) {
      throw new Error(`Encryption key version ${String(version)} must be 32 bytes`);
    }
  }
  const currentKey = keys.get(currentVersion);
  if (!currentKey) {
    throw new Error(`No encryption key for current version ${String(currentVersion)}`);
  }

  return {
    currentVersion,

    encrypt(plaintext, context) {
      // A fresh random IV per value: GCM must never reuse an IV with the same key.
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(ALGORITHM, currentKey, iv);
      cipher.setAAD(Buffer.from(context, 'utf8'));
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return {
        data: Buffer.concat([iv, cipher.getAuthTag(), ciphertext]),
        keyVersion: currentVersion,
      };
    },

    decrypt(sealed, context) {
      const key = keys.get(sealed.keyVersion);
      if (!key) {
        throw new DecryptionError(`Unknown encryption key version ${String(sealed.keyVersion)}`);
      }

      const data = Buffer.from(sealed.data);
      if (data.length < IV_BYTES + TAG_BYTES) {
        throw new DecryptionError('Encrypted value is too short');
      }

      const iv = data.subarray(0, IV_BYTES);
      const tag = data.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
      const ciphertext = data.subarray(IV_BYTES + TAG_BYTES);

      try {
        const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
        decipher.setAAD(Buffer.from(context, 'utf8'));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      } catch {
        // Node's error says only that authentication failed; keep it that vague.
        throw new DecryptionError('Encrypted value could not be decrypted');
      }
    },
  };
}

/** Builds the cipher from `TOKEN_ENCRYPTION_KEY`. There is one key so far: version 1. */
export function tokenCipherFromEnv(env: { TOKEN_ENCRYPTION_KEY: string }): TokenCipher {
  return createTokenCipher(new Map([[1, Buffer.from(env.TOKEN_ENCRYPTION_KEY, 'base64')]]), 1);
}

/** A URL-safe random string with `bytes` bytes of entropy (43 characters for 32 bytes). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** SHA-256 of a string, hex encoded. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** SHA-256 of a string, base64url encoded (the PKCE `S256` transformation). */
export function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}

/**
 * Compares two strings without leaking, through timing, where they differ.
 * Hashing first gives both sides the same length, which `timingSafeEqual` requires.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a, 'utf8').digest();
  const right = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(left, right);
}
