import { setTimeout as sleep } from 'node:timers/promises';
import { apiErrorSchema } from '@codeatlas/shared';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createBareApp,
  createTestContext,
  resetRedis,
  type TestContext,
} from '../../test/context.js';
import { createRedis, type Redis } from '../lib/redis.js';
import { rateLimit } from './rateLimit.js';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext();
});

beforeEach(async () => {
  await resetRedis(ctx.redis);
});

afterAll(async () => {
  await ctx.close();
});

function limitedApp(options: { limit: number; windowMs: number; redis?: Redis }) {
  return createBareApp((bare) => {
    bare.use(
      rateLimit({
        redis: options.redis ?? ctx.redis,
        logger: ctx.logger,
        name: 'test',
        limit: options.limit,
        windowMs: options.windowMs,
        // Lets a test act as different clients.
        key: (req) => req.get('X-Client') ?? 'default',
      }),
    );
    bare.get('/', (_req, res) => {
      res.json({ data: 'ok' });
    });
  });
}

describe('rateLimit', () => {
  it('allows requests up to the limit and reports the remaining quota', async () => {
    const app = limitedApp({ limit: 2, windowMs: 60_000 });

    const first = await request(app).get('/');
    const second = await request(app).get('/');

    expect(first.status).toBe(200);
    expect(first.headers['ratelimit-limit']).toBe('2');
    expect(first.headers['ratelimit-remaining']).toBe('1');
    expect(second.status).toBe(200);
    expect(second.headers['ratelimit-remaining']).toBe('0');
    expect(first.headers['retry-after']).toBeUndefined();
  });

  it('returns 429 with Retry-After and the error envelope once the limit is exceeded', async () => {
    const app = limitedApp({ limit: 2, windowMs: 60_000 });
    await request(app).get('/');
    await request(app).get('/');

    const response = await request(app).get('/');

    expect(response.status).toBe(429);
    const retryAfter = Number(response.headers['retry-after']);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(response.headers['ratelimit-remaining']).toBe('0');

    const { error } = apiErrorSchema.parse(response.body);
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.details).toEqual({ retryAfterSeconds: retryAfter });
    expect(error.requestId).toBe(response.headers['x-request-id']);
  });

  it('counts each client separately', async () => {
    const app = limitedApp({ limit: 1, windowMs: 60_000 });

    const alice = await request(app).get('/').set('X-Client', 'alice');
    const aliceAgain = await request(app).get('/').set('X-Client', 'alice');
    const bob = await request(app).get('/').set('X-Client', 'bob');

    expect(alice.status).toBe(200);
    expect(aliceAgain.status).toBe(429);
    expect(bob.status).toBe(200);
  });

  it('allows requests again after the window expires', async () => {
    const app = limitedApp({ limit: 1, windowMs: 300 });

    expect((await request(app).get('/')).status).toBe(200);
    expect((await request(app).get('/')).status).toBe(429);

    await sleep(400);

    expect((await request(app).get('/')).status).toBe(200);
  });

  it('sets an expiry on the counter so it cannot block a client forever', async () => {
    const app = limitedApp({ limit: 5, windowMs: 60_000 });

    await request(app).get('/');

    const ttl = await ctx.redis.pttl('ratelimit:test:default');
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60_000);
  });

  it('lets requests through when Redis is unreachable', async () => {
    const unreachable = createRedis('redis://127.0.0.1:1', ctx.logger);
    const app = limitedApp({ limit: 1, windowMs: 60_000, redis: unreachable });

    const first = await request(app).get('/');
    const second = await request(app).get('/');

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.headers['ratelimit-limit']).toBeUndefined();

    unreachable.disconnect();
  });
});

describe('rate limiting in the real application', () => {
  it('applies the global limit to API routes', async () => {
    const response = await request(ctx.app).get('/api/v1/does-not-exist');

    expect(response.status).toBe(404);
    expect(response.headers['ratelimit-limit']).toBe('300');
    expect(response.headers['ratelimit-remaining']).toBe('299');
  });
});
