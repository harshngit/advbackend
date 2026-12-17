import { Router, type Request, type Response } from 'express';
import { asyncHandler, sendList, sendResource } from '../../lib/http.js';
import { allowAdmin, authenticateAdmin, requireAdmin } from '../../middleware/adminAuth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import * as admin from './reports.admin.js';
import * as s from './reports.schemas.js';

/** Mounted by the admin router at /v1/admin: user reports, moderator + super. */
export const adminReportsRouter = Router();
const mod = [authenticateAdmin(), allowAdmin(['moderator', 'super'])];
const actor = (req: Request) => ({ adminId: requireAdmin(req).adminId, ip: req.ip ?? null });
const byId = { params: s.reportParams };

adminReportsRouter.get(
  '/reports',
  ...mod,
  validate({ query: s.listReportsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await admin.listReports(req.query as unknown as s.ListReportsQuery);
    sendList(res, out.items, out.nextCursor);
  }),
);
adminReportsRouter.get(
  '/reports/:id',
  ...mod,
  validate(byId),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await admin.viewReport(req.params.id!, actor(req))),
  ),
);
adminReportsRouter.post(
  '/reports/:id/resolve',
  ...mod,
  validate({ ...byId, body: s.resolveReportBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(
      res,
      await admin.resolveReport(req.params.id!, req.body as s.ResolveReportBody, actor(req)),
    ),
  ),
);
