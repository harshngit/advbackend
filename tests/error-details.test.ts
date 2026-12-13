import express, { type Express } from 'express';
import pg from 'pg';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { AppError } from '../src/lib/errors.js';
import { logger } from '../src/lib/logger.js';
import { createErrorHandler } from '../src/middleware/errorHandler.js';

/** A tiny app whose routes fail in different ways, behind the real error handler. */
function failingApp(exposeDetails: boolean): Express {
  const app = express();
  app.get('/crash', () => {
    throw new Error('secret internal detail: db password rejected');
  });
  app.get('/unavailable', () => {
    throw AppError.serviceUnavailable('File storage is not available right now.');
  });
  app.get('/db-unique', () => {
    const err = new pg.DatabaseError('duplicate key value violates unique constraint', 0, 'error');
    err.code = '23505';
    err.constraint = 'users_email_key';
    err.detail = 'Key (email)=(a@b.c) already exists.';
    throw err;
  });
  app.use(createErrorHandler({ exposeDetails }));
  return app;
}

const leaks = (body: unknown) =>
  /stack|secret internal detail|users_email_key|\n\s+at /.test(JSON.stringify(body));

describe('error responses without EXPOSE_ERROR_DETAILS (default)', () => {
  afterEach(() => vi.restoreAllMocks());
  const app = failingApp(false);

  it('500: generic message only, no stack or internal message; full error still logged', async () => {
    const logged = vi.spyOn(logger, 'error');
    const res = await request(app).get('/crash');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: {
        code: 'INTERNAL',
        message: 'Something went wrong. Please try again.',
        requestId: '',
      },
    });
    expect(leaks(res.body)).toBe(false);
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({
          message: expect.stringContaining('secret internal detail'),
        }),
      }),
      'unhandled error',
    );
  });

  it('503 AppError: its own message, no stack', async () => {
    const res = await request(app).get('/unavailable');
    expect(res.status).toBe(503);
    expect(res.body.error).toEqual({
      code: 'SERVICE_UNAVAILABLE',
      message: 'File storage is not available right now.',
      requestId: '',
    });
  });

  it('database errors: no constraint name or DB detail', async () => {
    const res = await request(app).get('/db-unique');
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'CONFLICT',
      message: 'This already exists.',
      requestId: '',
    });
    expect(leaks(res.body)).toBe(false);
  });

  it('the real app is built with details hidden (test env does not set the flag)', async () => {
    const res = await request(createApp()).get('/v1/nope');
    expect(res.status).toBe(404);
    expect(leaks(res.body)).toBe(false);
  });
});

describe('error responses with EXPOSE_ERROR_DETAILS=true', () => {
  const app = failingApp(true);

  it('500 includes the internal message and stack (same error shape)', async () => {
    const res = await request(app).get('/crash');
    expect(res.status).toBe(500);
    expect(res.body.error).toMatchObject({
      code: 'INTERNAL',
      message: 'Something went wrong. Please try again.',
      details: {
        message: 'secret internal detail: db password rejected',
        stack: expect.arrayContaining([expect.stringContaining('Error: secret internal detail')]),
      },
    });
  });

  it('database errors include constraint and detail', async () => {
    const res = await request(app).get('/db-unique');
    expect(res.body.error.details).toEqual({
      constraint: 'users_email_key',
      detail: 'Key (email)=(a@b.c) already exists.',
    });
  });
});
