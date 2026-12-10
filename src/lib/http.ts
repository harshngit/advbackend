import type { NextFunction, Request, RequestHandler, Response } from 'express';

/**
 * Response shapes from spec §2: a single resource is returned as-is (200 / 201);
 * lists are `{ items, nextCursor }` (nextCursor is null at the end), plus optional extras
 * such as `total` or `storage`.
 */
export interface ListBody<T> {
  items: T[];
  nextCursor: string | null;
  [extra: string]: unknown;
}

export function sendResource<T>(res: Response, resource: T, status = 200): void {
  res.status(status).json(resource);
}

export function sendList<T>(
  res: Response,
  items: T[],
  nextCursor: string | null,
  extra: Record<string, unknown> = {},
): void {
  const body: ListBody<T> = { ...extra, items, nextCursor };
  res.status(200).json(body);
}

export function sendNoContent(res: Response, status: 202 | 204 = 204): void {
  res.status(status).end();
}

/**
 * Express 4 does not forward rejected promises to the error handler; wrap every async controller.
 * Request types are asserted by the controller: `validate()` runs earlier in the chain and
 * replaces req.body / req.query / req.params with the parsed Zod output.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function asyncHandler<Req extends Request<any, any, any, any>>(
  fn: (req: Req, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    fn(req as Req, res, next).catch(next);
  };
}
