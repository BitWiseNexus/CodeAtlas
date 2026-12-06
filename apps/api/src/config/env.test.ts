import { describe, expect, it } from 'vitest';
import { EnvValidationError, parseEnv } from './env.js';

const validEnv = {
  WEB_ORIGIN: 'http://localhost:5173',
};

describe('parseEnv', () => {
  it('applies defaults when only required variables are set', () => {
    expect(parseEnv(validEnv)).toEqual({
      NODE_ENV: 'development',
      PORT: 3001,
      WEB_ORIGIN: 'http://localhost:5173',
      LOG_LEVEL: 'info',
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

  it('fails with a clear error naming the missing variable', () => {
    expect(() => parseEnv({})).toThrow(EnvValidationError);
    expect(() => parseEnv({})).toThrow(/WEB_ORIGIN/);
    expect(() => parseEnv({})).toThrow(/\.env\.example/);
  });

  it('reports every invalid variable at once', () => {
    let caught: unknown;
    try {
      parseEnv({ WEB_ORIGIN: 'not-a-url', PORT: '99999', LOG_LEVEL: 'loud' });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(EnvValidationError);
    const issues = (caught as EnvValidationError).issues.join('\n');
    expect(issues).toMatch(/WEB_ORIGIN/);
    expect(issues).toMatch(/PORT/);
    expect(issues).toMatch(/LOG_LEVEL/);
  });

  it('rejects a non-HTTP origin', () => {
    expect(() => parseEnv({ WEB_ORIGIN: 'ftp://localhost:5173' })).toThrow(/WEB_ORIGIN/);
  });
});
