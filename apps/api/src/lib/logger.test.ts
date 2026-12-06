import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString());
      callback();
    },
  });
  const logger = createLogger({ NODE_ENV: 'test', LOG_LEVEL: 'info' }, 'test', stream);
  return { logger, output: () => lines.join('') };
}

describe('logger redaction', () => {
  it('redacts sensitive keys at the top level', () => {
    const { logger, output } = capture();

    logger.info({ token: 'ghu_topsecret', password: 'p4ss', login: 'octocat' }, 'user signed in');

    expect(output()).not.toMatch(/ghu_topsecret|p4ss/);
    expect(output()).toMatch(/\[REDACTED\]/);
    expect(output()).toMatch(/octocat/);
  });

  it('redacts sensitive request headers', () => {
    const { logger, output } = capture();

    logger.info(
      {
        req: {
          headers: {
            authorization: 'Bearer abc.def.ghi',
            cookie: 'codeatlas_sid=session-secret',
            'x-hub-signature-256': 'sha256=deadbeef',
            'user-agent': 'vitest',
          },
        },
      },
      'incoming request',
    );

    expect(output()).not.toMatch(/abc\.def\.ghi|session-secret|deadbeef/);
    expect(output()).toMatch(/vitest/);
  });

  it('redacts sensitive keys one level down', () => {
    const { logger, output } = capture();

    logger.info(
      {
        credentials: { accessToken: 'at-123', refreshToken: 'rt-456' },
        config: { apiKey: 'AIza-secret', databaseUrl: 'postgresql://u:pw@host/db' },
      },
      'loaded',
    );

    expect(output()).not.toMatch(/at-123|rt-456|AIza-secret|u:pw@host/);
  });

  it('leaves ordinary fields untouched', () => {
    const { logger, output } = capture();

    logger.info({ requestId: 'abc', status: 200, path: '/api/v1/health' }, 'request completed');

    const line = JSON.parse(output()) as Record<string, unknown>;
    expect(line).toMatchObject({ requestId: 'abc', status: 200, path: '/api/v1/health' });
  });
});
