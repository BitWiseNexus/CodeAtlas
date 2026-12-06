import { describe, expect, it } from 'vitest';
import { EnvValidationError, parseEnv } from './env.js';

const validEnv = {
  WEB_ORIGIN: 'http://localhost:5173',
  DATABASE_URL: 'postgresql://codeatlas:pw@localhost:5433/codeatlas',
  REDIS_URL: 'redis://localhost:6380',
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
});
