import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  constantTimeEqual,
  createTokenCipher,
  DecryptionError,
  randomToken,
  sha256Base64Url,
  tokenCipherFromEnv,
} from './crypto.js';

const CONTEXT = 'github:access_token';
const SECRET = 'ghu_16C7e42F292c6912E7710c838347Ae178B4a';

function cipherWith(key: Buffer = randomBytes(32)) {
  return createTokenCipher(new Map([[1, key]]), 1);
}

describe('token cipher', () => {
  it('round-trips a value', () => {
    const cipher = cipherWith();

    const sealed = cipher.encrypt(SECRET, CONTEXT);

    expect(cipher.decrypt(sealed, CONTEXT)).toBe(SECRET);
    expect(sealed.keyVersion).toBe(1);
  });

  it('round-trips non-ASCII text and the empty string', () => {
    const cipher = cipherWith();

    for (const value of ['', 'pässwörd ✓ 鍵']) {
      expect(cipher.decrypt(cipher.encrypt(value, CONTEXT), CONTEXT)).toBe(value);
    }
  });

  it('stores iv, auth tag and ciphertext, and never the plaintext', () => {
    const sealed = cipherWith().encrypt(SECRET, CONTEXT);

    // 12-byte IV + 16-byte tag + one ciphertext byte per plaintext byte.
    expect(sealed.data.length).toBe(12 + 16 + Buffer.byteLength(SECRET));
    expect(sealed.data.toString('utf8')).not.toContain(SECRET);
    expect(sealed.data.toString('latin1')).not.toContain('ghu_');
  });

  it('produces different output every time for the same input', () => {
    const cipher = cipherWith();

    const first = cipher.encrypt(SECRET, CONTEXT);
    const second = cipher.encrypt(SECRET, CONTEXT);

    expect(first.data.equals(second.data)).toBe(false);
  });

  it.each([
    ['the ciphertext', 12 + 16 + 3],
    ['the auth tag', 12 + 2],
    ['the IV', 4],
  ])('detects a modified byte in %s', (_part, offset) => {
    const cipher = cipherWith();
    const sealed = cipher.encrypt(SECRET, CONTEXT);

    const tampered = Buffer.from(sealed.data);
    tampered.writeUInt8(tampered.readUInt8(offset) ^ 0x01, offset);

    expect(() => cipher.decrypt({ ...sealed, data: tampered }, CONTEXT)).toThrow(DecryptionError);
  });

  it('rejects truncated data', () => {
    const cipher = cipherWith();
    const sealed = cipher.encrypt(SECRET, CONTEXT);

    expect(() => cipher.decrypt({ ...sealed, data: sealed.data.subarray(0, 20) }, CONTEXT)).toThrow(
      DecryptionError,
    );
    expect(() =>
      cipher.decrypt({ ...sealed, data: sealed.data.subarray(0, sealed.data.length - 1) }, CONTEXT),
    ).toThrow(DecryptionError);
  });

  it('cannot decrypt with a different key', () => {
    const sealed = cipherWith().encrypt(SECRET, CONTEXT);

    expect(() => cipherWith().decrypt(sealed, CONTEXT)).toThrow(DecryptionError);
  });

  it('cannot decrypt a value under a different context', () => {
    const cipher = cipherWith();
    const sealed = cipher.encrypt(SECRET, 'github:refresh_token');

    expect(() => cipher.decrypt(sealed, 'github:access_token')).toThrow(DecryptionError);
  });

  it('does not reveal the plaintext or the key in the error', () => {
    const key = randomBytes(32);
    const sealed = cipherWith(key).encrypt(SECRET, CONTEXT);

    let message = '';
    try {
      cipherWith().decrypt(sealed, CONTEXT);
    } catch (error) {
      message = error instanceof Error ? `${error.message} ${error.stack ?? ''}` : '';
    }

    expect(message).toMatch(/could not be decrypted/);
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain(key.toString('base64'));
    expect(message).not.toContain(key.toString('hex'));
  });

  it('reads values sealed with an older key version and writes with the current one', () => {
    const oldKey = randomBytes(32);
    const newKey = randomBytes(32);
    const before = createTokenCipher(new Map([[1, oldKey]]), 1);
    const after = createTokenCipher(
      new Map([
        [1, oldKey],
        [2, newKey],
      ]),
      2,
    );

    const old = before.encrypt(SECRET, CONTEXT);

    expect(after.decrypt(old, CONTEXT)).toBe(SECRET);
    expect(after.encrypt(SECRET, CONTEXT).keyVersion).toBe(2);
  });

  it('rejects a value whose key version is unknown', () => {
    const cipher = cipherWith();
    const sealed = cipher.encrypt(SECRET, CONTEXT);

    expect(() => cipher.decrypt({ ...sealed, keyVersion: 9 }, CONTEXT)).toThrow(
      /Unknown encryption key version 9/,
    );
  });

  it('refuses to be created with a key of the wrong size or without the current key', () => {
    expect(() => createTokenCipher(new Map([[1, randomBytes(16)]]), 1)).toThrow(/32 bytes/);
    expect(() => createTokenCipher(new Map([[1, randomBytes(32)]]), 2)).toThrow(
      /No encryption key for current version 2/,
    );
  });

  it('is built from the TOKEN_ENCRYPTION_KEY variable', () => {
    const key = randomBytes(32);
    const fromEnv = tokenCipherFromEnv({ TOKEN_ENCRYPTION_KEY: key.toString('base64') });

    const sealed = cipherWith(key).encrypt(SECRET, CONTEXT);

    expect(fromEnv.decrypt(sealed, CONTEXT)).toBe(SECRET);
  });
});

describe('random and hashing helpers', () => {
  it('generates URL-safe tokens with the requested entropy', () => {
    const token = randomToken(32);

    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken(32)).not.toBe(token);
  });

  it('computes the PKCE S256 challenge from RFC 7636 appendix B', () => {
    expect(sha256Base64Url('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });

  it('compares strings by value, including strings of different lengths', () => {
    expect(constantTimeEqual('same-value', 'same-value')).toBe(true);
    expect(constantTimeEqual('same-value', 'same-valuE')).toBe(false);
    expect(constantTimeEqual('short', 'a much longer string')).toBe(false);
    expect(constantTimeEqual('', '')).toBe(true);
  });
});
