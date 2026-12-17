import { Router, type Request, type RequestHandler, type Response } from 'express';
import { AppError } from '../../lib/errors.js';
import { asyncHandler, sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { allowAdmin, authenticateAdmin, requireAdmin } from '../../middleware/adminAuth.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate, type RequestSchemas } from '../../middleware/validate.js';
import { enforce } from '../../lib/rateLimit.js';
import * as admin from './careers.admin.js';
import * as applications from './careers.applications.js';
import { CAREERS } from './careers.config.js';
import { renderResumeGone, renderResumePage } from './careers.page.js';
import * as resume from './careers.resume.js';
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

// --- applications --------------------------------------------------------------------------------
jobsRouter.get(
  '/applications/mine',
  route(
    { query: s.myApplicationsQuery },
    asyncHandler(async (req: Request, res: Response) => {
      const q = req.query as unknown as s.MyApplicationsQuery;
      const out = await applications.listMyApplications(me(req), q);
      sendList(res, out.items, out.nextCursor);
    }),
  ),
);
jobsRouter.post(
  '/applications/:id/withdraw',
  route(
    byId,
    asyncHandler(async (req: Request, res: Response) =>
      sendResource(res, await applications.withdraw(me(req), idOf(req))),
    ),
  ),
);
jobsRouter.post(
  '/applications/:id/status',
  route(
    { ...byId, body: s.applicationStatusBody },
    asyncHandler(async (req: Request, res: Response) => {
      const { status } = req.body as { status: 'shortlisted' | 'rejected' | 'hired' };
      sendResource(res, await applications.setStatus(me(req), idOf(req), status));
    }),
  ),
);
jobsRouter.post(
  '/applications/:id/chat',
  verified(
    byId,
    asyncHandler(async (req: Request, res: Response) => {
      const out = await applications.openApplicantChat(me(req), idOf(req));
      sendResource(res, out.thread, out.created ? 201 : 200);
    }),
  ),
);
jobsRouter.get(
  '/:id/applications',
  route(
    { ...byId, query: s.applicantsQuery },
    asyncHandler(async (req: Request, res: Response) => {
      const q = req.query as unknown as s.ApplicantsQuery;
      const out = await applications.listApplicants(me(req), idOf(req), q);
      sendList(res, out.items, out.nextCursor);
    }),
  ),
);
jobsRouter.post(
  '/:id/apply',
  route(
    { ...byId, body: s.applyBody },
    idempotency(),
    asyncHandler(async (req: Request, res: Response) => {
      const auth = requireAuth(req);
      const caller = { userId: auth.userId, suspended: auth.advStatus === 'suspended' };
      sendResource(res, await applications.apply(caller, idOf(req), req.body as s.ApplyBody), 201);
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
// Résumé: mine at /v1/resume, another advocate's at /v1/advocates/:id/resume, the public link at
// /v1/public/resume/:slug (JSON) and /r/:slug (page).
// ---------------------------------------------------------------------------------------------
export const resumeRouter = Router();
resumeRouter.get(
  '/',
  route(
    {},
    asyncHandler(async (req: Request, res: Response) =>
      sendResource(res, { resume: await resume.getMine(me(req)) }),
    ),
  ),
);
resumeRouter.put(
  '/',
  route(
    { body: s.putResumeBody },
    asyncHandler(async (req: Request, res: Response) =>
      sendResource(res, { resume: await resume.putMine(me(req), req.body as s.PutResumeBody) }),
    ),
  ),
);
resumeRouter.delete(
  '/',
  route(
    {},
    asyncHandler(async (req: Request, res: Response) => {
      await resume.removeMine(me(req));
      sendNoContent(res);
    }),
  ),
);
resumeRouter.post(
  '/link',
  route(
    {},
    asyncHandler(async (req: Request, res: Response) =>
      sendResource(res, { resume: await resume.newLink(me(req)) }),
    ),
  ),
);

/** Mounted at /v1/advocates (before the public profile). */
export const advocateResumeRouter = Router();
advocateResumeRouter.get(
  '/:id/resume',
  verified(
    byId,
    asyncHandler(async (req: Request, res: Response) =>
      sendResource(res, await resume.ofAdvocate(me(req), idOf(req))),
    ),
  ),
);

const privatePage = (res: Response) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
};
const limitPublic = (req: Request) =>
  enforce(`public-resume:${req.ip ?? 'unknown'}`, CAREERS.publicResumePerMin, 60);
const slugOf = (req: Request) => req.params.slug as string;

/** Mounted at /v1/public/resume: no sign-in, rate limited, not indexed. */
export const publicResumeRouter = Router();
publicResumeRouter.get(
  '/:slug',
  (_req, res, next) => {
    privatePage(res);
    next();
  },
  validate({ params: s.resumeSlugParams }),
  asyncHandler(async (req: Request, res: Response) => {
    await limitPublic(req);
    sendResource(res, await resume.byLink(slugOf(req)));
  }),
);

/** Mounted at /r (outside /v1): the page the link opens. */
export const resumePageRouter = Router();
resumePageRouter.get(
  '/:slug',
  asyncHandler(async (req: Request, res: Response) => {
    privatePage(res);
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    res.type('html');
    try {
      await limitPublic(req);
      res.status(200).send(renderResumePage(await resume.byLink(slugOf(req))));
    } catch (err) {
      const status = err instanceof AppError ? err.status : 500;
      if (status >= 500) throw err;
      res.status(status).send(renderResumeGone());
    }
  }),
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
