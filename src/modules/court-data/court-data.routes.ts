import { Router, type Request, type Response } from 'express';
import { asyncHandler, sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { rateLimit } from '../../lib/rateLimit.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import * as s from './court-data.schemas.js';
import * as svc from './court-data.service.js';
import * as listings from './listings.js';
import * as search from './search.js';
import * as orders from './orders.js';

/**
 * Module 17-1 app routes. Verified advocates only (client → 403, unverified → 403
 * ADVOCATE_NOT_VERIFIED); another advocate's case → 404. The app never talks to the provider.
 *   /v1/court-cases/lookup, /v1/court-cases/link
 *   /v1/cases/:id/court-link, /v1/cases/:id/court-data, /v1/cases/:id/court-data/refresh
 */
const guard = [authenticate(), allow(['advocate'], { verified: true })];
// Paid lookups: a per-user cap on top of the plan limits and the daily budget.
const tapLimit = rateLimit({
  name: 'court-data-tap',
  limit: 30,
  windowSec: 3600,
  key: (req) => req.auth?.userId,
});

const caller = (req: Request): svc.Caller => ({
  userId: requireAuth(req).userId,
  ip: req.ip ?? null,
});

export const courtCasesRouter = Router();
courtCasesRouter.post(
  '/lookup',
  ...guard,
  tapLimit,
  validate({ body: s.lookupBody }),
  asyncHandler(async (req: Request, res: Response) => {
    sendResource(res, await svc.lookup(caller(req), (req.body as s.LookupBody).cnr));
  }),
);
courtCasesRouter.post(
  '/link',
  ...guard,
  tapLimit,
  validate({ body: s.linkBody }),
  idempotency(),
  asyncHandler(async (req: Request, res: Response) => {
    sendResource(res, await svc.linkNewCase(caller(req), req.body as s.LinkBody), 201);
  }),
);

// 17-3: my cases listed today (from the 06:30 IST cause-list check; no cost per request).
courtCasesRouter.get(
  '/today',
  ...guard,
  validate({ query: listings.todayQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as { date?: string };
    sendList(res, await listings.myListings(requireAuth(req).userId, q.date), null);
  }),
);

// 17-5: find my cases (case search v2; same query cached 24 h for everyone).
courtCasesRouter.get(
  '/search',
  ...guard,
  tapLimit,
  validate({ query: search.searchQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const r = await search.searchCases(
      requireAuth(req).userId,
      req.query as unknown as search.SearchQuery,
    );
    sendList(res, r.items, r.nextCursor, {
      totalHits: r.totalHits,
      cached: r.cached,
      fetchedAt: r.fetchedAt,
      source: r.source,
    });
  }),
);
courtCasesRouter.get(
  '/search/filters',
  ...guard,
  validate({ query: search.filtersQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const r = await search.searchFilters(
      requireAuth(req).userId,
      req.query as unknown as Parameters<typeof search.searchFilters>[1],
    );
    sendList(res, r.items, null);
  }),
);

/** Mounted at /v1/cases (next to the Module 6 case routes). */
export const caseCourtRouter = Router();
caseCourtRouter.post(
  '/:id/court-link',
  ...guard,
  tapLimit,
  validate({ params: s.caseIdParams, body: s.attachBody }),
  idempotency(),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    sendResource(
      res,
      await svc.attachToCase(caller(req), req.params.id, req.body as s.AttachBody),
      201,
    );
  }),
);
caseCourtRouter.delete(
  '/:id/court-link',
  ...guard,
  validate({ params: s.caseIdParams }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    await svc.unlink(caller(req), req.params.id);
    sendNoContent(res);
  }),
);
caseCourtRouter.get(
  '/:id/court-data',
  ...guard,
  validate({ params: s.caseIdParams }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    sendResource(res, await svc.getCourtData(caller(req), req.params.id));
  }),
);
caseCourtRouter.post(
  '/:id/court-data/refresh',
  ...guard,
  validate({ params: s.caseIdParams }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    sendResource(res, await svc.refreshNow(caller(req), req.params.id));
  }),
);

// --- 17-2 court orders -------------------------------------------------------------------------
caseCourtRouter.get(
  '/:id/court-orders',
  ...guard,
  validate({ params: s.caseIdParams }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    const list = await orders.listCaseOrders(requireAuth(req).userId, req.params.id);
    sendList(res, list.items, list.nextCursor);
  }),
);

/** Mounted at /v1/court/orders. Only advocates with an active link to the order's CNR (else 404). */
export const courtOrdersRouter = Router();
courtOrdersRouter.get(
  '/:id',
  ...guard,
  validate({ params: s.orderIdParams }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    sendResource(res, await orders.getOrder(requireAuth(req).userId, req.params.id));
  }),
);
courtOrdersRouter.get(
  '/:id/pdf',
  ...guard,
  tapLimit,
  validate({ params: s.orderIdParams }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    sendResource(res, await orders.getOrderPdf(requireAuth(req).userId, req.params.id));
  }),
);
