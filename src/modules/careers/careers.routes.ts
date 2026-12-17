import { Router, type Request, type RequestHandler, type Response } from 'express';
import { asyncHandler, sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { allowAdmin, authenticateAdmin, requireAdmin } from '../../middleware/adminAuth.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate, type RequestSchemas } from '../../middleware/validate.js';
import * as admin from './careers.admin.js';
import * as s from './careers.schemas.js';
import * as jobs from './careers.service.js';

/**
 * Mounted at /v1/jobs (Module 19, plans/19-careers.md). Advocates only, verified or not (law
 * students sign up as advocates and stay unverified); clients get 403. Posting needs `verified`.
 */
export const jobsRouter = Router();

const route = (schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  authenticate(),
  allow(['advocate']),
  validate(schemas),
  ...rest,
];
const verified = (schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  authenticate(),
  allow(['advocate'], { verified: true }),
  validate(schemas),
  ...rest,
];
const byId = { params: s.jobParams };
const me = (req: Request) => requireAuth(req).userId;
const idOf = (req: Request) => req.params.id as string;

// --- literal paths first ---------------------------------------------------------------------
jobsRouter.get(
  '/',
  route(
    { query: s.listJobsQuery },
    asyncHandler(async (req: Request, res: Response) => {
      const out = await jobs.listJobs(me(req), req.query as unknown as s.ListJobsQuery);
      sendList(res, out.items, out.nextCursor);
    }),
  ),
);
jobsRouter.post(
  '/',
  verified(
    { body: s.createJobBody },
    idempotency(),
    asyncHandler(async (req: Request, res: Response) =>
      sendResource(res, await jobs.createJob(me(req), req.body as s.CreateJobBody), 201),
    ),
  ),
);
jobsRouter.get(
  '/mine',
  route(
    { query: s.myJobsQuery },
    asyncHandler(async (req: Request, res: Response) => {
      const out = await jobs.listMine(me(req), req.query as unknown as s.MyJobsQuery);
      sendList(res, out.items, out.nextCursor);
    }),
  ),
);

// --- one listing -------------------------------------------------------------------------------
jobsRouter.get(
  '/:id',
  route(
    byId,
    asyncHandler(async (req: Request, res: Response) =>
      sendResource(res, await jobs.getJob(me(req), idOf(req))),
    ),
  ),
);
jobsRouter.patch(
  '/:id',
  verified(
    { ...byId, body: s.updateJobBody },
    asyncHandler(async (req: Request, res: Response) =>
      sendResource(res, await jobs.updateJob(me(req), idOf(req), req.body as s.UpdateJobBody)),
    ),
  ),
);
jobsRouter.delete(
  '/:id',
  route(
    byId,
    asyncHandler(async (req: Request, res: Response) => {
      await jobs.deleteJob(me(req), idOf(req));
      sendNoContent(res);
    }),
  ),
);
jobsRouter.post(
  '/:id/close',
  route(
    { ...byId, body: s.closeJobBody },
    asyncHandler(async (req: Request, res: Response) => {
      const { reason } = req.body as { reason: 'poster' | 'filled' };
      sendResource(res, await jobs.closeJob(me(req), idOf(req), reason));
    }),
  ),
);
jobsRouter.post(
  '/:id/reopen',
  verified(
    { ...byId, body: s.reopenJobBody },
    asyncHandler(async (req: Request, res: Response) => {
      const { applyBy } = req.body as { applyBy?: string | null };
      sendResource(res, await jobs.reopenJob(me(req), idOf(req), applyBy));
    }),
  ),
);
jobsRouter.post(
  '/:id/report',
  route(
    { ...byId, body: s.reportJobBody },
    idempotency(),
    asyncHandler(async (req: Request, res: Response) => {
      const out = await jobs.reportJob(me(req), idOf(req), req.body as s.ReportJobBody);
      sendResource(res, { reportId: out.reportId }, out.created ? 201 : 200);
    }),
  ),
);

// ---------------------------------------------------------------------------------------------
// Admin: mounted by the admin router at /v1/admin (/v1/admin/jobs is the background jobs page).
// ---------------------------------------------------------------------------------------------
export const adminCareersRouter = Router();
const mod = [authenticateAdmin(), allowAdmin(['moderator', 'super'])];
const actor = (req: Request) => ({ adminId: requireAdmin(req).adminId, ip: req.ip ?? null });
const reasonOf = (req: Request) => (req.body as { reason: string }).reason;

adminCareersRouter.get(
  '/careers/jobs',
  ...mod,
  validate({ query: s.adminJobsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await admin.listForAdmin(req.query as unknown as s.AdminJobsQuery);
    sendList(res, out.items, out.nextCursor);
  }),
);
adminCareersRouter.get(
  '/careers/jobs/:id',
  ...mod,
  validate(byId),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await admin.viewJob(idOf(req), actor(req))),
  ),
);
adminCareersRouter.post(
  '/careers/jobs/:id/approve',
  ...mod,
  validate(byId),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await admin.approveJob(idOf(req), actor(req))),
  ),
);
adminCareersRouter.post(
  '/careers/jobs/:id/reject',
  ...mod,
  validate({ ...byId, body: s.jobReasonBody }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await admin.rejectJob(idOf(req), reasonOf(req), actor(req))),
  ),
);
adminCareersRouter.post(
  '/careers/jobs/:id/remove',
  ...mod,
  validate({ ...byId, body: s.jobReasonBody }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await admin.removeJob(idOf(req), reasonOf(req), actor(req))),
  ),
);
