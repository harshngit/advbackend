import { Router, type Request, type RequestHandler, type Response } from 'express';
import { OPEN_REQUESTS } from '../../config/open-requests.js';
import { asyncHandler, sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { enforce } from '../../lib/rateLimit.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate, type RequestSchemas } from '../../middleware/validate.js';
import * as advocate from './open-requests.advocate.js';
import * as client from './open-requests.client.js';
import * as reports from './open-requests.reports.js';
import * as s from './open-requests.schemas.js';

/**
 * Mounted at /v1/open-requests (Module 15d, plans/15d-open-requests.md). Clients post, edit and
 * close their own; VERIFIED advocates browse, hide, dismiss and accept. Wrong role → 403, not
 * visible → 404.
 */
export const openRequestsRouter = Router();

const forClient = (schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  authenticate(),
  allow(['client']),
  validate(schemas),
  ...rest,
];
const forAdvocate = (schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  authenticate(),
  allow(['advocate'], { verified: true }),
  validate(schemas),
  ...rest,
];
const me = (req: Request) => requireAuth(req).userId;
const idOf = (req: Request) => req.params.id as string;
const byId = { params: s.requestParams };
const perMinute = (name: string, limit: number) =>
  asyncHandler(async (req: Request, _res: Response, next) => {
    await enforce(`${name}:${me(req)}`, limit, 60, 'Too many requests. Please wait a moment.');
    next();
  });
const reads = perMinute('open-req-read', OPEN_REQUESTS.readsPerMinute);

// --- client --------------------------------------------------------------------------------------
openRequestsRouter.post(
  '/',
  forClient(
    { body: s.createRequestBody },
    idempotency(),
    asyncHandler(async (req: Request, res: Response) =>
      sendResource(res, await client.createRequest(me(req), req.body as s.CreateRequestBody), 201),
    ),
  ),
);
openRequestsRouter.get(
  '/mine',
  forClient(
    { query: s.mineQuery },
    asyncHandler(async (req: Request, res: Response) => {
      const out = await client.listMine(me(req), req.query as unknown as s.MineQuery);
      sendList(res, out.items, out.nextCursor);
    }),
  ),
);
openRequestsRouter.get(
  '/mine/:id',
  forClient(
    byId,
    asyncHandler(async (req: Request, res: Response) =>
      sendResource(res, await client.getMine(me(req), idOf(req))),
    ),
  ),
);
openRequestsRouter.patch(
  '/:id',
  forClient(
    { ...byId, body: s.updateRequestBody },
    asyncHandler(async (req: Request, res: Response) => {
      const body = req.body as s.UpdateRequestBody;
      sendResource(res, await client.updateRequest(me(req), idOf(req), body));
    }),
  ),
);
openRequestsRouter.post(
  '/:id/close',
  forClient(
    { ...byId, body: s.closeRequestBody },
    asyncHandler(async (req: Request, res: Response) => {
      const body = req.body as s.CloseRequestBody;
      sendResource(res, await client.closeRequest(me(req), idOf(req), body));
    }),
  ),
);

// --- advocate ------------------------------------------------------------------------------------
openRequestsRouter.get(
  '/feed',
  forAdvocate(
    { query: s.feedQuery },
    reads,
    asyncHandler(async (req: Request, res: Response) =>
      sendResource(res, await advocate.feed(me(req), req.query as unknown as s.FeedQuery)),
    ),
  ),
);
openRequestsRouter.get(
  '/home',
  forAdvocate(
    {},
    reads,
    asyncHandler(async (req: Request, res: Response) =>
      sendResource(res, await advocate.home(me(req))),
    ),
  ),
);
openRequestsRouter.get(
  '/accepted',
  forAdvocate(
    { query: s.acceptedQuery },
    reads,
    asyncHandler(async (req: Request, res: Response) => {
      const q = req.query as unknown as s.AcceptedQuery;
      const out = await advocate.listAccepted(me(req), q);
      sendList(res, out.items, out.nextCursor);
    }),
  ),
);
openRequestsRouter.get(
  '/:id',
  forAdvocate(
    byId,
    reads,
    asyncHandler(async (req: Request, res: Response) =>
      sendResource(res, await advocate.getForAdvocate(me(req), idOf(req))),
    ),
  ),
);
openRequestsRouter.post(
  '/:id/hide',
  forAdvocate(
    byId,
    asyncHandler(async (req: Request, res: Response) =>
      sendResource(res, await advocate.hide(me(req), idOf(req))),
    ),
  ),
);
openRequestsRouter.delete(
  '/:id/hide',
  forAdvocate(
    byId,
    asyncHandler(async (req: Request, res: Response) =>
      sendResource(res, await advocate.unhide(me(req), idOf(req))),
    ),
  ),
);
openRequestsRouter.post(
  '/:id/dismiss',
  forAdvocate(
    byId,
    asyncHandler(async (req: Request, res: Response) => {
      await advocate.dismiss(me(req), idOf(req));
      sendNoContent(res);
    }),
  ),
);
openRequestsRouter.post(
  '/:id/report',
  forAdvocate(
    { ...byId, body: s.reportRequestBody },
    idempotency(),
    asyncHandler(async (req: Request, res: Response) => {
      const out = await reports.reportRequest(me(req), idOf(req), req.body as s.ReportRequestBody);
      sendResource(res, out, out.created ? 201 : 200);
    }),
  ),
);
openRequestsRouter.post(
  '/:id/accept',
  forAdvocate(
    { ...byId, body: s.acceptBody },
    perMinute('open-req-accept', OPEN_REQUESTS.acceptsPerMinute),
    idempotency(),
    asyncHandler(async (req: Request, res: Response) => {
      const out = await advocate.accept(me(req), idOf(req), req.body as s.AcceptBody);
      sendResource(res, out.request, out.created ? 201 : 200);
    }),
  ),
);
