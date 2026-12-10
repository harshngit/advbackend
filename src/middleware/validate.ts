import type { RequestHandler } from 'express';
import type { ZodError, ZodTypeAny } from 'zod';
import { AppError, type FieldError } from '../lib/errors.js';

type Location = 'body' | 'query' | 'params';

export interface RequestSchemas {
  body?: ZodTypeAny;
  query?: ZodTypeAny;
  params?: ZodTypeAny;
}

export function toFieldErrors(location: FieldError['location'], error: ZodError): FieldError[] {
  return error.issues.map((i) => ({
    location,
    path: i.path.join('.'),
    message: i.message,
    code: i.code,
  }));
}

/**
 * Parses req.params, req.query and req.body with the given Zod schemas and replaces them with
 * the parsed output (coerced, defaulted, unknown keys stripped). All failures are reported
 * together as 400 VALIDATION_FAILED with `details.fields`.
 */
export function validate(schemas: RequestSchemas): RequestHandler {
  return (req, _res, next) => {
    const fields: FieldError[] = [];

    for (const location of ['params', 'query', 'body'] as const satisfies Location[]) {
      const schema = schemas[location];
      if (!schema) continue;
      const result = schema.safeParse(req[location] ?? {});
      if (result.success) {
        req[location] = result.data;
      } else {
        fields.push(...toFieldErrors(location, result.error));
      }
    }

    next(fields.length > 0 ? AppError.validation(fields) : undefined);
  };
}
