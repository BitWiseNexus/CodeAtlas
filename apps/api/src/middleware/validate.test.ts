import { apiErrorSchema } from '@codeatlas/shared';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createBareApp } from '../../test/context.js';
import { validate } from './validate.js';

const schemas = {
  params: z.strictObject({ id: z.uuid() }),
  query: z.strictObject({ limit: z.coerce.number().int().min(1).max(100).default(25) }),
  body: z.strictObject({ title: z.string().min(1).max(200), tags: z.array(z.string()).max(3) }),
};

const app = createBareApp((bare) => {
  bare.use(express.json());

  bare.post(
    '/items/:id',
    validate(schemas, ({ params, query, body }, _req, res) => {
      res.json({ data: { params, query, body } });
    }),
  );

  bare.get(
    '/search',
    validate({ query: schemas.query }, async ({ query }, _req, res) => {
      await Promise.resolve();
      res.json({ data: query });
    }),
  );
});

const validId = '0193a5c2-7b1e-7c3a-9f00-3f2b8d1e4a55';
const validBody = { title: 'Hello', tags: ['a'] };

describe('validate', () => {
  it('passes parsed params, query and body to the handler', async () => {
    const response = await request(app).post(`/items/${validId}?limit=10`).send(validBody);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: { params: { id: validId }, query: { limit: 10 }, body: validBody },
    });
  });

  it('applies defaults and coercions before the handler runs', async () => {
    const response = await request(app).get('/search');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: { limit: 25 } });
  });

  it('rejects an invalid body with the issue path prefixed by the request part', async () => {
    const response = await request(app).post(`/items/${validId}`).send({ title: '', tags: [] });

    expect(response.status).toBe(400);
    const { error } = apiErrorSchema.parse(response.body);
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.message).toBe('Request validation failed');
    expect(error.details).toEqual([{ path: 'body.title', message: expect.any(String) as string }]);
  });

  it('reports problems from params, query and body together', async () => {
    const response = await request(app)
      .post('/items/not-a-uuid?limit=500')
      .send({ title: 'ok', tags: ['a', 'b', 'c', 'd'] });

    expect(response.status).toBe(400);
    const details = apiErrorSchema.parse(response.body).error.details as { path: string }[];
    expect(details.map((issue) => issue.path).sort()).toEqual([
      'body.tags',
      'params.id',
      'query.limit',
    ]);
  });

  it('rejects unknown keys in the body and the query', async () => {
    const response = await request(app)
      .post(`/items/${validId}?limit=5&debug=true`)
      .send({ ...validBody, isAdmin: true });

    expect(response.status).toBe(400);
    const details = apiErrorSchema.parse(response.body).error.details as {
      path: string;
      message: string;
    }[];
    expect(details).toHaveLength(2);
    expect(details.map((issue) => issue.message).join(' ')).toMatch(/isAdmin/);
    expect(details.map((issue) => issue.message).join(' ')).toMatch(/debug/);
  });

  it('rejects a missing body', async () => {
    const response = await request(app).post(`/items/${validId}`);

    expect(response.status).toBe(400);
    expect(apiErrorSchema.parse(response.body).error.code).toBe('VALIDATION_ERROR');
  });

  it('does not run the handler when validation fails', async () => {
    let calls = 0;
    const counting = createBareApp((bare) => {
      bare.get(
        '/count',
        validate({ query: schemas.query }, (_input, _req, res) => {
          calls += 1;
          res.json({ data: null });
        }),
      );
    });

    await request(counting).get('/count?limit=0');

    expect(calls).toBe(0);
  });
});
