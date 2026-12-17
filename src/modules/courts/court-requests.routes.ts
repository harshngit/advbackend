import { Router, type Request, type Response } from 'express';
import { asyncHandler, sendList, sendResource } from '../../lib/http.js';
import { rateLimit } from '../../lib/rateLimit.js';
import { allowAdmin, authenticateAdmin, requireAdmin } from '../../middleware/adminAuth.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import type { AdminActor } from '../enrolment/enrolment.service.js';
import * as s from './court-requests.schemas.js';
import * as service from './court-requests.service.js';

/** Mounted at /v1/court-requests. Any signed-in role. */
export const courtRequestsRouter = Router();

courtRequestsRouter.post(
  '/',
  authenticate(),
  allow('any'),
  validate({ body: s.createCourtRequestBody }),
  idempotency(),
  // After idempotency: a replayed request doesn't use up the limit.
  rateLimit({
    name: 'court-requests',
    limit: s.COURT_REQUESTS_PER_DAY,
    windowSec: 24 * 3600,
    key: (req) => req.auth?.userId,
  }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(
      res,
      await service.createRequest(requireAuth(req).userId, req.body as s.CreateCourtRequestBody),
      201,
    ),
  ),
);
courtRequestsRouter.get(
  '/mine',
  authenticate(),
  allow('any'),
  validate({ query: s.myCourtRequestsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await service.listMine(
      requireAuth(req).userId,
      req.query as unknown as s.MyCourtRequestsQuery,
    );
    sendList(res, out.items, out.nextCursor);
  }),
);

/** Mounted inside the admin router (/v1/admin). Super + moderator; every decision is audited. */
export const adminCourtRequestsRouter = Router();

const editors = [authenticateAdmin(), allowAdmin(['moderator', 'super'])];
const actorOf = (req: Request): AdminActor => {
  const admin = requireAdmin(req);
  return { adminId: admin.adminId, roles: admin.roles, ip: req.ip ?? null };
};
const params = s.courtRequestIdParams;
const idOf = (req: Request) => req.params.id as string;

adminCourtRequestsRouter.get(
  '/court-requests',
  ...editors,
  validate({ query: s.adminCourtRequestsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await service.listForAdmin(req.query as unknown as s.AdminCourtRequestsQuery);
    sendList(res, out.items, out.nextCursor);
  }),
);
adminCourtRequestsRouter.post(
  '/court-requests/:id/approve',
  ...editors,
  validate({ params, body: s.approveCourtRequestBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(
      res,
      await service.approve(idOf(req), req.body as s.ApproveCourtRequestBody, actorOf(req)),
    ),
  ),
);
adminCourtRequestsRouter.post(
  '/court-requests/:id/merge',
  ...editors,
  validate({ params, body: s.mergeCourtRequestBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(
      res,
      await service.merge(idOf(req), req.body as s.MergeCourtRequestBody, actorOf(req)),
    ),
  ),
);
adminCourtRequestsRouter.post(
  '/court-requests/:id/reject',
  ...editors,
  validate({ params, body: s.rejectCourtRequestBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(
      res,
      await service.reject(idOf(req), req.body as s.RejectCourtRequestBody, actorOf(req)),
    ),
  ),
);
