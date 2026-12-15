import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '../src/app.js';
import { AppError } from '../src/lib/errors.js';
import { asyncHandler, sendList, sendResource } from '../src/lib/http.js';
import { errorHandler, notFound } from '../src/middleware/errorHandler.js';
import { requestLogger } from '../src/middleware/requestLogger.js';
import { validate } from '../src/middleware/validate.js';

const app = createApp();
const REQUEST_ID = '6f1c2a9e-4b7d-4e2a-9c3f-1a2b3c4d5e6f';

describe('app conventions (spec §2)', () => {
  it('serves the API under /v1 and returns the error shape with requestId', async () => {
    const res = await request(app).get('/v1/does-not-exist').set('X-Request-Id', REQUEST_ID);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Route GET /v1/does-not-exist not found.',
        requestId: REQUEST_ID,
      },
    });
  });

  it('rejects malformed JSON with 400 VALIDATION_FAILED', async () => {
    const res = await request(app)
      .post('/v1/anything')
      .set('Content-Type', 'application/json')
      .send('{"phone": ');

    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: 'VALIDATION_FAILED', details: { fields: [] } });
    expect(res.body.error.requestId).toBe(res.headers['x-request-id']);
  });

  it('generates a request id, or echoes a safe incoming one', async () => {
    const generated = await request(app).get('/health/live');
    expect(generated.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);

    const echoed = await request(app).get('/health/live').set('X-Request-Id', REQUEST_ID);
    expect(echoed.headers['x-request-id']).toBe(REQUEST_ID);

    const unsafe = await request(app).get('/health/live').set('X-Request-Id', '<script>');
    expect(unsafe.headers['x-request-id']).not.toBe('<script>');
  });

  it('sends CORS headers only for allow-listed origins and allows the app headers', async () => {
    const allowed = await request(app)
      .options('/v1/sos')
      .set('Origin', 'http://allowed.test')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'idempotency-key,x-refresh-token');
    expect(allowed.headers['access-control-allow-origin']).toBe('http://allowed.test');
    expect(allowed.headers['access-control-allow-headers']).toMatch(/idempotency-key/i);
    expect(allowed.headers['access-control-allow-headers']).toMatch(/x-refresh-token/i);

    const blocked = await request(app).get('/health/live').set('Origin', 'http://evil.test');
    expect(blocked.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('outside production, allows any localhost port and any requested header', async () => {
    for (const origin of ['http://localhost:3000', 'http://127.0.0.1:5174', 'http://localhost']) {
      const res = await request(app)
        .options('/v1/admin/users/bulk-delete')
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'authorization,content-type,cache-control');
      expect(res.status).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe(origin);
      expect(res.headers['access-control-allow-headers']).toMatch(/cache-control/i);
    }
    const lookalike = await request(app)
      .get('/health/live')
      .set('Origin', 'http://localhost.evil.test');
    expect(lookalike.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('sets security headers and hides the framework', async () => {
    const res = await request(app).get('/health/live');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('validate(), response helpers and errorHandler', () => {
  const testApp = express();
  testApp.use(requestLogger);
  testApp.use(express.json());
  testApp.post(
    '/items/:id',
    validate({
      params: z.object({ id: z.string().uuid() }),
      query: z.object({ limit: z.coerce.number().int().max(100).default(20) }),
      body: z.object({ name: z.string().min(1) }),
    }),
    asyncHandler(async (req, res) => {
      sendResource(res, { params: req.params, query: req.query, body: req.body }, 201);
    }),
  );
  testApp.get(
    '/items',
    asyncHandler(async (_req, res) => {
      sendList(res, [{ id: 1 }], null, { total: 1 });
    }),
  );
  testApp.get(
    '/boom',
    asyncHandler(async () => {
      throw new Error('kaboom');
    }),
  );
  testApp.get(
    '/forbidden',
    asyncHandler(async () => {
      throw AppError.forbidden(undefined, 'ADVOCATE_NOT_VERIFIED');
    }),
  );
  testApp.get(
    '/limited',
    asyncHandler(async () => {
      throw AppError.rateLimited(42);
    }),
  );
  testApp.use(notFound);
  testApp.use(errorHandler);

  const id = '3f2b8a40-1d2c-4b5e-9f6a-7c8d9e0f1a2b';

  it('returns the resource directly with parsed, coerced and defaulted values', async () => {
    const res = await request(testApp).post(`/items/${id}`).send({ name: 'Rohan', extra: 'x' });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({ params: { id }, query: { limit: 20 }, body: { name: 'Rohan' } });
  });

  it('returns lists as { items, nextCursor } plus extras', async () => {
    const res = await request(testApp).get('/items');
    expect(res.body).toEqual({ total: 1, items: [{ id: 1 }], nextCursor: null });
  });

  it('reports every invalid location under details.fields', async () => {
    const res = await request(testApp).post('/items/not-a-uuid?limit=500').send({});

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    const locations = res.body.error.details.fields.map((f: { location: string }) => f.location);
    expect(locations).toEqual(expect.arrayContaining(['params', 'query', 'body']));
  });

  it('maps AppError to its status and code', async () => {
    const res = await request(testApp).get('/forbidden');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ADVOCATE_NOT_VERIFIED');
  });

  it('sets Retry-After on 429 RATE_LIMITED', async () => {
    const res = await request(testApp).get('/limited');
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('42');
    expect(res.body.error.code).toBe('RATE_LIMITED');
  });

  it('turns unexpected errors into 500 INTERNAL', async () => {
    const res = await request(testApp).get('/boom');
    expect(res.status).toBe(500);
    expect(res.body.error).toMatchObject({
      code: 'INTERNAL',
      message: 'Something went wrong. Please try again.',
    });
  });
});
