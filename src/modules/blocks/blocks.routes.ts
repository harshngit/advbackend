import { Router, type Request, type Response } from 'express';
import { asyncHandler, sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import { listBlocksQuery, userIdParams, type ListBlocksQuery } from './blocks.schemas.js';
import * as service from './blocks.service.js';

/** Mounted at /v1/me/blocks. Any role; only the caller's own list. */
export const blocksMeRouter = Router();
blocksMeRouter.get(
  '/',
  authenticate(),
  allow('any'),
  validate({ query: listBlocksQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await service.list(
      requireAuth(req).userId,
      req.query as unknown as ListBlocksQuery,
    );
    sendList(res, out.items, out.nextCursor);
  }),
);

/** Mounted at /v1/users. */
export const usersRouter = Router();
usersRouter.post(
  '/:id/block',
  authenticate(),
  allow('any'),
  validate({ params: userIdParams }),
  idempotency(),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    const out = await service.block(requireAuth(req).userId, req.params.id);
    sendResource(res, out.item, out.created ? 201 : 200);
  }),
);
usersRouter.delete(
  '/:id/block',
  authenticate(),
  allow('any'),
  validate({ params: userIdParams }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    await service.unblock(requireAuth(req).userId, req.params.id);
    sendNoContent(res);
  }),
);
