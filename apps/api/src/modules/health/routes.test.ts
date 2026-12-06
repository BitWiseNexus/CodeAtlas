import { healthResponseSchema } from '@codeatlas/shared';
import { pino } from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';

const app = createApp({ logger: pino({ level: 'silent' }) });

describe('GET /api/v1/health', () => {
  it('returns 200 with status and version in the success envelope', async () => {
    const response = await request(app).get('/api/v1/health');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/application\/json/);

    const body = healthResponseSchema.parse(response.body);
    expect(body.data.status).toBe('ok');
    expect(body.data.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('sets a unique X-Request-Id on every response', async () => {
    const first = await request(app).get('/api/v1/health');
    const second = await request(app).get('/api/v1/health');

    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    expect(first.headers['x-request-id']).toMatch(uuid);
    expect(second.headers['x-request-id']).toMatch(uuid);
    expect(first.headers['x-request-id']).not.toBe(second.headers['x-request-id']);
  });

  it('ignores a client-supplied request ID', async () => {
    const response = await request(app).get('/api/v1/health').set('X-Request-Id', 'forged-id');

    expect(response.headers['x-request-id']).not.toBe('forged-id');
  });

  it('does not advertise the framework', async () => {
    const response = await request(app).get('/api/v1/health');

    expect(response.headers['x-powered-by']).toBeUndefined();
  });
});
