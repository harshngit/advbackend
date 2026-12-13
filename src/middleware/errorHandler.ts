import type { ErrorRequestHandler, RequestHandler } from 'express';
import pg from 'pg';
import { ZodError } from 'zod';
import { env } from '../config/env.js';
import { AppError, ErrorCode } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { toFieldErrors } from './validate.js';

export const notFound: RequestHandler = (req, _res, next) => {
  next(AppError.notFound(`Route ${req.method} ${req.path} not found.`));
};

/**
 * Postgres errors that reach here are bugs in a service, but some map cleanly to client errors.
 * Constraint names / DB messages are internal: only included when `expose` is on.
 */
function fromDatabaseError(err: pg.DatabaseError, expose: boolean): AppError | undefined {
  const details = expose ? { constraint: err.constraint, detail: err.detail } : undefined;
  switch (err.code) {
    case '23505': // unique_violation
      return AppError.conflict(ErrorCode.CONFLICT, 'This already exists.', details);
    case '23503': // foreign_key_violation
      return AppError.businessRule(
        'REFERENCE_NOT_FOUND',
        'A referenced item does not exist.',
        details,
      );
    case '23514': // check_violation
    case '22P02': // invalid_text_representation (e.g. malformed uuid)
    case '22007': // invalid_datetime_format
    case '22008': // datetime_field_overflow
      return new AppError(400, ErrorCode.VALIDATION_FAILED, 'Some fields are missing or invalid.', {
        details: { fields: [], ...details },
      });
    default:
      return undefined;
  }
}

function normalise(err: unknown, expose: boolean): AppError {
  if (err instanceof AppError) return err;

  if (err instanceof ZodError) return AppError.validation(toFieldErrors('body', err));

  if (err instanceof pg.DatabaseError) {
    const mapped = fromDatabaseError(err, expose);
    if (mapped) return mapped;
  }

  // body-parser errors
  const type = (err as { type?: unknown } | null)?.type;
  if (type === 'entity.parse.failed') {
    return new AppError(400, ErrorCode.VALIDATION_FAILED, 'The request body is not valid JSON.', {
      details: { fields: [] },
    });
  }
  if (type === 'entity.too.large') {
    return new AppError(413, ErrorCode.PAYLOAD_TOO_LARGE, 'The request body is too large.');
  }

  return new AppError(500, ErrorCode.INTERNAL, 'Something went wrong. Please try again.', {
    cause: err,
  });
}

/**
 * Sends the spec §2 error shape: `{ error: { code, message, details?, requestId } }`.
 *
 * Stack traces and internal error messages are NEVER sent unless `exposeDetails` is on
 * (EXPOSE_ERROR_DETAILS=true, default false in every NODE_ENV). The full error is always logged.
 */
export function createErrorHandler(options: { exposeDetails: boolean }): ErrorRequestHandler {
  const expose = options.exposeDetails;
  return (err, req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }

    const appError = normalise(err, expose);
    const log = req.log ?? logger;

    if (appError.status >= 500) {
      log.error({ err }, 'unhandled error');
    } else if (!(err instanceof AppError)) {
      log.warn({ err }, 'request error');
    }

    let details: Record<string, unknown> | undefined = appError.details;
    if (appError.status >= 500 && expose && err instanceof Error) {
      details = { message: err.message, stack: err.stack?.split('\n') };
    }

    if (appError.retryAfterSec !== undefined) {
      res.setHeader('Retry-After', String(Math.ceil(appError.retryAfterSec)));
    }

    res.status(appError.status).json({
      error: {
        code: appError.code,
        message: appError.message,
        ...(details !== undefined ? { details } : {}),
        requestId: String(req.id ?? res.getHeader('X-Request-Id') ?? ''),
      },
    });
  };
}

export const errorHandler = createErrorHandler({ exposeDetails: env.EXPOSE_ERROR_DETAILS });
