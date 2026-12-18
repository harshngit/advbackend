import { Router, type Request, type RequestHandler, type Response } from 'express';
import { asyncHandler, sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate, type RequestSchemas } from '../../middleware/validate.js';
import { feedGate } from '../feed/feed.gate.js';
import * as s from './network.schemas.js';
import * as net from './network.service.js';

/**
 * Module 18c: follows + connections. authenticate → FEED_MODE gate (404) → advocates (clients 403);
 * acting and the connections screens need verification (403 ADVOCATE_NOT_VERIFIED).
 */
const read = (schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  authenticate(),
  feedGate(),
  allow(['advocate']),
  validate(schemas),
  ...rest,
];
const act = (schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  authenticate(),
  feedGate(),
  allow(['advocate'], { verified: true }),
  validate(schemas),
  ...rest,
];
const byId = { params: s.idParams };
const me = (req: unknown) => requireAuth(req as Request).userId;
type IdReq<B = unknown> = Request<{ id: string }, unknown, B>;
const query = <T>(req: unknown) => (req as Request).query as unknown as T;

/** Mounted at /v1/users (next to blocks + posts). */
export const followsRouter = Router();
followsRouter.post(
  '/:id/follow',
  act(
    byId,
    asyncHandler(async (req: IdReq, res: Response) => {
      await net.follow(me(req), req.params.id);
      sendNoContent(res);
    }),
  ),
);
followsRouter.delete(
  '/:id/follow',
  act(
    byId,
    asyncHandler(async (req: IdReq, res: Response) => {
      await net.unfollow(me(req), req.params.id);
      sendNoContent(res);
    }),
  ),
);
for (const which of ['followers', 'following'] as const) {
  followsRouter.get(
    `/:id/${which}`,
    read(
      { ...byId, query: s.pageQuery },
      asyncHandler(async (req: IdReq, res: Response) => {
        const out = await net.listFollows(me(req), req.params.id, which, query<s.PageQuery>(req));
        sendList(res, out.items, out.nextCursor);
      }),
    ),
  );
}

/** Mounted at /v1/connections */
export const connectionsRouter = Router();
connectionsRouter.get(
  '/',
  act(
    { query: s.listConnectionsQuery },
    asyncHandler(async (req: Request, res: Response) => {
      const out = await net.listConnections(me(req), query<s.ListConnectionsQuery>(req));
      sendList(res, out.items, out.nextCursor);
    }),
  ),
);
connectionsRouter.get(
  '/suggestions',
  act(
    {},
    asyncHandler(async (req: Request, res: Response) => {
      sendResource(res, await net.suggestions(me(req)));
    }),
  ),
);
connectionsRouter.post(
  '/',
  act(
    { body: s.connectBody },
    idempotency(),
    asyncHandler(async (req: Request, res: Response) => {
      const b = req.body as s.ConnectBody;
      sendResource(res, await net.requestConnection(me(req), b.userId), 201);
    }),
  ),
);
connectionsRouter.post(
  '/:id/accept',
  act(
    byId,
    asyncHandler(async (req: IdReq, res: Response) => {
      sendResource(res, await net.acceptConnection(me(req), req.params.id));
    }),
  ),
);
connectionsRouter.post(
  '/:id/decline',
  act(
    byId,
    asyncHandler(async (req: IdReq, res: Response) => {
      sendResource(res, await net.declineConnection(me(req), req.params.id));
    }),
  ),
);
connectionsRouter.delete(
  '/:id',
  act(
    byId,
    asyncHandler(async (req: IdReq, res: Response) => {
      await net.removeConnection(me(req), req.params.id);
      sendNoContent(res);
    }),
  ),
);
