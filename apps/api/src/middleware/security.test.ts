import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '../../test/context.js';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext();
});

afterAll(async () => {
  await ctx.close();
});

describe('security headers', () => {
  it('sets hardening headers on every response', async () => {
    const response = await request(ctx.app).get('/api/v1/health');

    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-security-policy']).toBeDefined();
    expect(response.headers['x-frame-options']).toBeDefined();
  });
});

describe('CORS', () => {
  it('allows the configured web origin with credentials', async () => {
    const response = await request(ctx.app).get('/api/v1/health').set('Origin', ctx.env.WEB_ORIGIN);

    expect(response.headers['access-control-allow-origin']).toBe(ctx.env.WEB_ORIGIN);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
    expect(response.headers['access-control-expose-headers']).toMatch(/X-Request-Id/);
  });

  it('never reflects another origin', async () => {
    const response = await request(ctx.app)
      .get('/api/v1/health')
      .set('Origin', 'https://evil.example');

    expect(response.headers['access-control-allow-origin']).not.toBe('https://evil.example');
    expect(response.headers['access-control-allow-origin']).not.toBe('*');
  });

  it('answers a preflight request with the allowed methods and headers', async () => {
    const response = await request(ctx.app)
      .options('/api/v1/health')
      .set('Origin', ctx.env.WEB_ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,x-requested-with');

    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-methods']).toMatch(/POST/);
    expect(response.headers['access-control-allow-headers']).toMatch(/X-Requested-With/i);
  });
});
