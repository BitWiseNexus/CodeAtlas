import { apiErrorSchema } from '@codeatlas/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createBareApp,
  createTestContext,
  CSRF_HEADERS,
  type TestContext,
} from '../../test/context.js';
import { csrfProtection } from './csrf.js';

const ORIGIN = 'http://localhost:5173';

const app = createBareApp((bare) => {
  bare.use(csrfProtection({ WEB_ORIGIN: ORIGIN }));
  bare.all('/thing', (req, res) => {
    res.json({ data: { method: req.method } });
  });
});

describe('csrfProtection', () => {
  it.each(['get', 'head', 'options'] as const)(
    'lets %s requests through unchecked',
    async (method) => {
      const response = await request(app)[method]('/thing');

      expect(response.status).toBe(200);
    },
  );

  it.each(['post', 'put', 'patch', 'delete'] as const)(
    'accepts %s with the custom header and the web origin',
    async (method) => {
      const response = await request(app)[method]('/thing').set(CSRF_HEADERS);

      expect(response.status).toBe(200);
    },
  );

  it.each(['post', 'put', 'patch', 'delete'] as const)(
    'rejects %s without any CSRF headers',
    async (method) => {
      const response = await request(app)[method]('/thing');

      expect(response.status).toBe(403);
      expect(apiErrorSchema.parse(response.body).error.code).toBe('CSRF_REJECTED');
    },
  );

  it('rejects a request with the right origin but no custom header', async () => {
    const response = await request(app).post('/thing').set('Origin', ORIGIN);

    expect(response.status).toBe(403);
  });

  it('rejects a request with the custom header but no Origin', async () => {
    const response = await request(app).post('/thing').set('X-Requested-With', 'codeatlas');

    expect(response.status).toBe(403);
  });

  it.each([
    'http://evil.example',
    'https://localhost:5173',
    'http://localhost:5174',
    'http://localhost:5173.evil.example',
    'http://localhost',
    'null',
  ])('rejects the origin %s', async (origin) => {
    const response = await request(app)
      .post('/thing')
      .set('X-Requested-With', 'codeatlas')
      .set('Origin', origin);

    expect(response.status).toBe(403);
  });

  it('rejects a wrong value in the custom header', async () => {
    const response = await request(app)
      .post('/thing')
      .set('X-Requested-With', 'XMLHttpRequest')
      .set('Origin', ORIGIN);

    expect(response.status).toBe(403);
  });

  it('accepts the web origin when WEB_ORIGIN is configured with a trailing slash', async () => {
    const lenient = createBareApp((bare) => {
      bare.use(csrfProtection({ WEB_ORIGIN: `${ORIGIN}/` }));
      bare.post('/thing', (_req, res) => {
        res.status(204).end();
      });
    });

    const response = await request(lenient).post('/thing').set(CSRF_HEADERS);

    expect(response.status).toBe(204);
  });
});

describe('CSRF protection in the real application', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestContext();
  });

  afterAll(async () => {
    await ctx.close();
  });

  it('rejects a state-changing API request that lacks the headers, before authentication', async () => {
    const response = await request(ctx.app).post('/api/v1/auth/logout');

    expect(response.status).toBe(403);
    expect(apiErrorSchema.parse(response.body).error.code).toBe('CSRF_REJECTED');
  });

  it('lets the same request reach authentication once the headers are present', async () => {
    const response = await request(ctx.app).post('/api/v1/auth/logout').set(CSRF_HEADERS);

    expect(response.status).toBe(401);
    expect(apiErrorSchema.parse(response.body).error.code).toBe('UNAUTHENTICATED');
  });
});
