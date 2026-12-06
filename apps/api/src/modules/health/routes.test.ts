import { apiErrorSchema, healthResponseSchema, readinessResponseSchema } from '@codeatlas/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '../../../test/context.js';
import { createApp } from '../../app.js';
import { createDb } from '../../lib/db.js';
import { createRedis } from '../../lib/redis.js';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext();
});

afterAll(async () => {
  await ctx.close();
});

describe('GET /api/v1/health', () => {
  it('returns 200 with status and version in the success envelope', async () => {
    const response = await request(ctx.app).get('/api/v1/health');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/application\/json/);

    const body = healthResponseSchema.parse(response.body);
    expect(body.data.status).toBe('ok');
    expect(body.data.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('sets a unique X-Request-Id on every response', async () => {
    const first = await request(ctx.app).get('/api/v1/health');
    const second = await request(ctx.app).get('/api/v1/health');

    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    expect(first.headers['x-request-id']).toMatch(uuid);
    expect(second.headers['x-request-id']).toMatch(uuid);
    expect(first.headers['x-request-id']).not.toBe(second.headers['x-request-id']);
  });

  it('ignores a client-supplied request ID', async () => {
    const response = await request(ctx.app).get('/api/v1/health').set('X-Request-Id', 'forged-id');

    expect(response.headers['x-request-id']).not.toBe('forged-id');
  });

  it('does not advertise the framework', async () => {
    const response = await request(ctx.app).get('/api/v1/health');

    expect(response.headers['x-powered-by']).toBeUndefined();
  });

  it('is not rate limited', async () => {
    const response = await request(ctx.app).get('/api/v1/health');

    expect(response.headers['ratelimit-limit']).toBeUndefined();
  });
});

describe('GET /api/v1/health/ready', () => {
  it('returns 200 when the database and Redis are reachable', async () => {
    const response = await request(ctx.app).get('/api/v1/health/ready');

    expect(response.status).toBe(200);
    expect(readinessResponseSchema.parse(response.body).data).toEqual({
      status: 'ready',
      checks: { database: 'ok', redis: 'ok' },
    });
  });

  it('returns 503 naming the database when it is unreachable', async () => {
    // Nothing listens on port 1, so the connection is refused immediately.
    const unreachableDb = createDb('postgresql://nobody:secret-pw@127.0.0.1:1/missing');
    const app = createApp({ ...ctx, indexQueue: ctx.queue, db: unreachableDb });

    const response = await request(app).get('/api/v1/health/ready');

    expect(response.status).toBe(503);
    const { error } = apiErrorSchema.parse(response.body);
    expect(error.code).toBe('SERVICE_UNAVAILABLE');
    expect(error.details).toEqual({ checks: { database: 'down', redis: 'ok' } });
    expect(error.requestId).toBe(response.headers['x-request-id']);

    // No connection details may leak to an unauthenticated caller.
    const raw = JSON.stringify(response.body);
    expect(raw).not.toMatch(/secret-pw|127\.0\.0\.1|ECONNREFUSED|nobody/);

    await unreachableDb.$disconnect();
  });

  it('returns 503 naming Redis when it is unreachable', async () => {
    const unreachableRedis = createRedis('redis://127.0.0.1:1', ctx.logger);
    const app = createApp({ ...ctx, indexQueue: ctx.queue, redis: unreachableRedis });

    const response = await request(app).get('/api/v1/health/ready');

    expect(response.status).toBe(503);
    const { error } = apiErrorSchema.parse(response.body);
    expect(error.code).toBe('SERVICE_UNAVAILABLE');
    expect(error.details).toEqual({ checks: { database: 'ok', redis: 'down' } });

    unreachableRedis.disconnect();
  });

  it('keeps the liveness probe working while dependencies are down', async () => {
    const unreachableDb = createDb('postgresql://nobody:pw@127.0.0.1:1/missing');
    const unreachableRedis = createRedis('redis://127.0.0.1:1', ctx.logger);
    const app = createApp({
      ...ctx,
      indexQueue: ctx.queue,
      db: unreachableDb,
      redis: unreachableRedis,
    });

    const response = await request(app).get('/api/v1/health');

    expect(response.status).toBe(200);

    unreachableRedis.disconnect();
    await unreachableDb.$disconnect();
  });
});
