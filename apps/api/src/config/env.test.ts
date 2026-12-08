import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EnvValidationError, parseEnv } from './env.js';

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });

function base64(text: string | Buffer): string {
  return Buffer.from(text).toString('base64');
}

/** The key file as GitHub issues it. */
const PKCS1_KEY = base64(rsa.privateKey.export({ type: 'pkcs1', format: 'pem' }));

const validEnv = {
  WEB_ORIGIN: 'http://localhost:5173',
  DATABASE_URL: 'postgresql://codeatlas:pw@localhost:5433/codeatlas',
  REDIS_URL: 'redis://localhost:6380',
  GITHUB_APP_CLIENT_ID: 'Iv23liExampleClientId',
  GITHUB_APP_CLIENT_SECRET: 'example-client-secret',
  GITHUB_APP_SLUG: 'codeatlas-local',
  GITHUB_APP_PRIVATE_KEY: PKCS1_KEY,
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
};

function issuesOf(source: Record<string, string | undefined>): string {
  try {
    parseEnv(source);
  } catch (error) {
    if (error instanceof EnvValidationError) {
      return error.message;
    }
    throw error;
  }
  throw new Error('Expected parseEnv to throw');
}

describe('parseEnv', () => {
  it('applies defaults when only required variables are set', () => {
    expect(parseEnv(validEnv)).toEqual({
      NODE_ENV: 'development',
      PORT: 3001,
      LOG_LEVEL: 'info',
      INDEX_MAX_FILE_BYTES: 512 * 1024,
      INDEX_MAX_FILES: 20_000,
      INDEX_MAX_ARCHIVE_BYTES: 500 * 1024 * 1024,
      INDEX_MAX_CHUNKS: 200_000,
      GEMINI_MODEL_FAST: 'gemini-3.5-flash-lite',
      GEMINI_MODEL_QUALITY: 'gemini-3.8-flash',
      GEMINI_EMBEDDING_MODEL: 'gemini-embedding-2',
      GEMINI_FAST_RPM: 15,
      GEMINI_FAST_TPM: 250_000,
      GEMINI_FAST_RPD: 500,
      GEMINI_QUALITY_RPM: 5,
      GEMINI_QUALITY_TPM: 250_000,
      GEMINI_QUALITY_RPD: 20,
      GEMINI_EMBED_RPM: 100,
      GEMINI_EMBED_TPM: 30_000,
      GEMINI_EMBED_RPD: 1_000,
      ...validEnv,
    });
  });

  it('coerces PORT to a number', () => {
    expect(parseEnv({ ...validEnv, PORT: '4000' }).PORT).toBe(4000);
  });

  it('treats empty strings as unset', () => {
    expect(parseEnv({ ...validEnv, LOG_LEVEL: '', PORT: '' })).toMatchObject({
      LOG_LEVEL: 'info',
      PORT: 3001,
    });
  });

  it('fails with a clear error naming every missing required variable', () => {
    expect(() => parseEnv({})).toThrow(EnvValidationError);

    const message = issuesOf({});
    expect(message).toMatch(/WEB_ORIGIN/);
    expect(message).toMatch(/DATABASE_URL/);
    expect(message).toMatch(/REDIS_URL/);
    expect(message).toMatch(/GITHUB_APP_CLIENT_ID/);
    expect(message).toMatch(/GITHUB_APP_CLIENT_SECRET/);
    expect(message).toMatch(/GITHUB_APP_SLUG/);
    expect(message).toMatch(/GITHUB_APP_PRIVATE_KEY/);
    expect(message).toMatch(/TOKEN_ENCRYPTION_KEY/);
    expect(message).toMatch(/\.env\.example/);
  });

  it('reports every invalid variable at once', () => {
    const message = issuesOf({
      ...validEnv,
      WEB_ORIGIN: 'not-a-url',
      PORT: '99999',
      LOG_LEVEL: 'loud',
    });

    expect(message).toMatch(/WEB_ORIGIN/);
    expect(message).toMatch(/PORT/);
    expect(message).toMatch(/LOG_LEVEL/);
  });

  it('rejects a non-HTTP web origin', () => {
    expect(issuesOf({ ...validEnv, WEB_ORIGIN: 'ftp://localhost:5173' })).toMatch(/WEB_ORIGIN/);
  });

  it('rejects connection strings with the wrong protocol', () => {
    const message = issuesOf({
      ...validEnv,
      DATABASE_URL: 'mysql://user:pw@localhost:3306/db',
      REDIS_URL: 'http://localhost:6380',
    });

    expect(message).toMatch(/DATABASE_URL/);
    expect(message).toMatch(/REDIS_URL/);
  });

  it('accepts the postgres:// and rediss:// protocol variants', () => {
    const env = parseEnv({
      ...validEnv,
      DATABASE_URL: 'postgres://user:pw@db.example.com:5432/app',
      REDIS_URL: 'rediss://cache.example.com:6380',
    });

    expect(env.DATABASE_URL).toBe('postgres://user:pw@db.example.com:5432/app');
    expect(env.REDIS_URL).toBe('rediss://cache.example.com:6380');
  });

  it('never echoes credentials from an invalid connection string', () => {
    const message = issuesOf({
      ...validEnv,
      DATABASE_URL: 'mysql://admin:hunter2-super-secret@localhost:3306/db',
    });

    expect(message).toMatch(/DATABASE_URL/);
    expect(message).not.toMatch(/hunter2-super-secret/);
    expect(message).not.toMatch(/admin/);
  });

  it.each([
    ['too short', Buffer.alloc(16, 1).toString('base64')],
    ['too long', Buffer.alloc(48, 1).toString('base64')],
    ['not base64', 'this is definitely not a base64 encoded key!'],
    ['hex instead of base64', 'ab'.repeat(32)],
  ])('rejects an encryption key that is %s without echoing it', (_label, key) => {
    const message = issuesOf({ ...validEnv, TOKEN_ENCRYPTION_KEY: key });

    expect(message).toMatch(/TOKEN_ENCRYPTION_KEY: must be 32 random bytes encoded as base64/);
    expect(message).not.toContain(key);
  });

  it('works without an AI key, and treats an empty one as none', () => {
    expect(parseEnv(validEnv).GEMINI_API_KEY).toBeUndefined();
    expect(parseEnv({ ...validEnv, GEMINI_API_KEY: '' }).GEMINI_API_KEY).toBeUndefined();
  });

  it('rejects an AI key that cannot be one, without echoing it', () => {
    const message = issuesOf({ ...validEnv, GEMINI_API_KEY: 'too-short-key' });

    expect(message).toMatch(/GEMINI_API_KEY/);
    expect(message).not.toContain('too-short-key');
  });

  it('works without a webhook secret, and treats an empty one as none', () => {
    expect(parseEnv(validEnv).GITHUB_WEBHOOK_SECRET).toBeUndefined();
    expect(
      parseEnv({ ...validEnv, GITHUB_WEBHOOK_SECRET: '' }).GITHUB_WEBHOOK_SECRET,
    ).toBeUndefined();
    const secret = 'a-long-enough-webhook-secret';
    expect(parseEnv({ ...validEnv, GITHUB_WEBHOOK_SECRET: secret }).GITHUB_WEBHOOK_SECRET).toBe(
      secret,
    );
  });

  it('rejects a webhook secret too short to be safe, without echoing it', () => {
    const message = issuesOf({ ...validEnv, GITHUB_WEBHOOK_SECRET: 'short-secret' });

    expect(message).toMatch(/GITHUB_WEBHOOK_SECRET: must be at least 16 characters/);
    expect(message).not.toContain('short-secret');
  });

  it('reads the models and the limits of each AI role', () => {
    const env = parseEnv({
      ...validEnv,
      GEMINI_API_KEY: 'AIzaSy-an-example-key-0123456789abcdef',
      GEMINI_EMBEDDING_MODEL: 'gemini-embedding-001',
      GEMINI_EMBED_RPM: '1500',
      GEMINI_EMBED_TPM: '1000000',
      GEMINI_EMBED_RPD: '25000',
    });

    expect(env).toMatchObject({
      GEMINI_EMBEDDING_MODEL: 'gemini-embedding-001',
      GEMINI_EMBED_RPM: 1500,
      GEMINI_EMBED_TPM: 1_000_000,
      GEMINI_EMBED_RPD: 25_000,
    });
  });

  it.each([
    ['GEMINI_EMBED_RPM', '0'],
    ['GEMINI_EMBED_TPM', '-5'],
    ['GEMINI_FAST_RPD', '2.5'],
    ['GEMINI_QUALITY_RPM', 'unlimited'],
    ['GEMINI_MODEL_FAST', 'models/gemini fast'],
    ['GEMINI_EMBEDDING_MODEL', '../other'],
  ])('rejects %s=%s', (name, value) => {
    expect(issuesOf({ ...validEnv, [name]: value })).toMatch(new RegExp(name));
  });

  it('accepts the app private key in PKCS#8 form as well', () => {
    const pkcs8 = base64(rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }));

    expect(parseEnv({ ...validEnv, GITHUB_APP_PRIVATE_KEY: pkcs8 }).GITHUB_APP_PRIVATE_KEY).toBe(
      pkcs8,
    );
  });

  it.each([
    [
      'the PEM text itself, not base64',
      () => rsa.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    ],
    ['a public key', () => base64(rsa.publicKey.export({ type: 'spki', format: 'pem' }))],
    [
      'a key of another kind',
      () =>
        base64(
          generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
            type: 'pkcs8',
            format: 'pem',
          }),
        ),
    ],
    ['base64 of something else', () => base64('-----BEGIN RSA PRIVATE KEY-----\nnot a key\n')],
    ['plain text', () => 'my-private-key'],
  ])('rejects an app private key that is %s without echoing it', (_label, makeKey) => {
    const key = makeKey();
    const message = issuesOf({ ...validEnv, GITHUB_APP_PRIVATE_KEY: key });

    expect(message).toMatch(/GITHUB_APP_PRIVATE_KEY: must be the GitHub App private key/);
    expect(message).not.toContain(key.slice(0, 40));
  });

  it.each(['has spaces', 'ends-with-dash-', 'https://github.com/apps/codeatlas', 'under_score'])(
    'rejects the app slug %j',
    (slug) => {
      expect(issuesOf({ ...validEnv, GITHUB_APP_SLUG: slug })).toMatch(/GITHUB_APP_SLUG/);
    },
  );
});
