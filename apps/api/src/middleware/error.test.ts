import { Writable } from 'node:stream';
import { apiErrorSchema } from '@codeatlas/shared';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createBareApp,
  createTestContext,
  CSRF_HEADERS,
  type TestContext,
} from '../../test/context.js';
import { AppError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';

const SECRET_DETAIL = 'connection string postgresql://admin:hunter2@db.internal:5432/prod';

/** Collects log lines so a test can assert what was (and was not) logged. */
function captureLogs() {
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

function buildApp(logs = captureLogs()) {
  const app = createBareApp((bare) => {
    bare.use(express.json({ limit: '1kb' }));

    bare.get('/app-error', () => {
      throw new AppError('NOT_FOUND', 404, 'Repository not found');
    });
    bare.get('/app-error-details', () => {
      throw new AppError('VALIDATION_ERROR', 400, 'Request validation failed', {
        details: [{ path: 'query.limit', message: 'Too big' }],
      });
    });
    bare.get('/sync-crash', () => {
      throw new Error(SECRET_DETAIL);
    });
    bare.get('/async-crash', async () => {
      await Promise.resolve();
      throw new Error(SECRET_DETAIL);
    });
    bare.post('/echo', (req, res) => {
      res.json({ data: req.body as unknown });
    });
  }, logs.logger);

  return { app, logs };
}

describe('error handling', () => {
  it('returns the error envelope for an AppError, with the request ID from the header', async () => {
    const { app } = buildApp();

    const response = await request(app).get('/app-error');

    expect(response.status).toBe(404);
    expect(response.headers['content-type']).toMatch(/application\/json/);
    const { error } = apiErrorSchema.parse(response.body);
    expect(error).toEqual({
      code: 'NOT_FOUND',
      message: 'Repository not found',
      requestId: response.headers['x-request-id'],
    });
  });

  it('includes details when the error carries them', async () => {
    const { app } = buildApp();

    const response = await request(app).get('/app-error-details');

    expect(response.status).toBe(400);
    expect(apiErrorSchema.parse(response.body).error.details).toEqual([
      { path: 'query.limit', message: 'Too big' },
    ]);
  });

  it('returns 404 NOT_FOUND for an unknown route', async () => {
    const { app } = buildApp();

    const response = await request(app).get('/nope');

    expect(response.status).toBe(404);
    expect(apiErrorSchema.parse(response.body).error.code).toBe('NOT_FOUND');
  });

  it.each(['/sync-crash', '/async-crash'])(
    'turns an unexpected error on %s into a generic 500 without leaking internals',
    async (route) => {
      const { app, logs } = buildApp();

      const response = await request(app).get(route);

      expect(response.status).toBe(500);
      const { error } = apiErrorSchema.parse(response.body);
      expect(error.code).toBe('INTERNAL_ERROR');
      expect(error.message).toBe('An unexpected error occurred');
      expect(error.details).toBeUndefined();

      const raw = JSON.stringify(response.body);
      expect(raw).not.toMatch(/hunter2|db\.internal|stack|\.ts:|at /);

      // The real cause is still available to operators, in the log.
      expect(logs.output()).toMatch(/request failed/);
      expect(logs.output()).toMatch(/db\.internal/);
    },
  );

  it('returns 400 VALIDATION_ERROR for a malformed JSON body', async () => {
    const { app } = buildApp();

    const response = await request(app)
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send('{"broken": ');

    expect(response.status).toBe(400);
    const { error } = apiErrorSchema.parse(response.body);
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.message).toBe('Request body could not be parsed');
  });

  it('returns 413 PAYLOAD_TOO_LARGE for an oversized body', async () => {
    const { app } = buildApp();

    const response = await request(app)
      .post('/echo')
      .send({ text: 'x'.repeat(2048) });

    expect(response.status).toBe(413);
    expect(apiErrorSchema.parse(response.body).error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('logs client errors without a stack trace', async () => {
    const { app, logs } = buildApp();

    await request(app).get('/app-error');

    expect(logs.output()).toMatch(/request rejected/);
    expect(logs.output()).not.toMatch(/"stack"/);
  });
});

describe('error handling in the real application', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestContext();
  });

  afterAll(async () => {
    await ctx.close();
  });

  it('returns the JSON envelope for an unknown API route', async () => {
    const response = await request(ctx.app).get('/api/v1/does-not-exist');

    expect(response.status).toBe(404);
    const { error } = apiErrorSchema.parse(response.body);
    expect(error.code).toBe('NOT_FOUND');
    expect(error.requestId).toBe(response.headers['x-request-id']);
  });

  it('returns the JSON envelope for a path outside the API prefix', async () => {
    const response = await request(ctx.app).get('/favicon.ico');

    expect(response.status).toBe(404);
    expect(apiErrorSchema.parse(response.body).error.code).toBe('NOT_FOUND');
  });

  it('rejects a JSON body over the 100 KB limit', async () => {
    const response = await request(ctx.app)
      .post('/api/v1/anything')
      .set(CSRF_HEADERS)
      .send({ text: 'x'.repeat(150 * 1024) });

    expect(response.status).toBe(413);
    expect(apiErrorSchema.parse(response.body).error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});
