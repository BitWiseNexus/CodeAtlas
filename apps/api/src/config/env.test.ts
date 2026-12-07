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
