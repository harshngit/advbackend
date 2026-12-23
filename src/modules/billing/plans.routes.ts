import { Router, type Request, type Response } from 'express';
import { AppError } from '../../lib/errors.js';
import { asyncHandler, sendList, sendResource } from '../../lib/http.js';
import { rateLimit } from '../../lib/rateLimit.js';
import { allowAdmin, authenticateAdmin, requireAdmin } from '../../middleware/adminAuth.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import type { Audience } from './catalog.js';
import * as coupons from './coupons.service.js';
import * as orders from './orders.service.js';
import * as paymentsAdmin from './payments.admin.js';
import * as payments from './payments.service.js';
import * as s from './plans.schemas.js';
import * as plans from './plans.service.js';

/**
 * Module 22 (plans/22-monetisation-recording.md).
 *   /v1/plans          clients + advocates: plans of their own audience, my plan, coupon check
 *   /v1/payments       clients + advocates: orders (own only)
 *   /v1/admin/plans, /v1/admin/coupons   super only, audited
 * Test accounts see and use plans like everyone else.
 */
const appUser = [authenticate(), allow(['client', 'advocate'])];
const who = (req: Request) => {
  const a = requireAuth(req);
  return { userId: a.userId, role: a.role as Audience };
};

export const plansRouter = Router();

plansRouter.get(
  '/',
  ...appUser,
  asyncHandler(async (req: Request, res: Response) => {
    const items = await plans.listPlans(who(req).role);
    sendList(res, items, null);
  }),
);
plansRouter.get(
  '/me',
  ...appUser,
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await plans.mySubscription(who(req).userId)),
  ),
);
const couponCheckLimit = rateLimit({ name: 'coupon-check', limit: 20, windowSec: 60 });
plansRouter.post(
  '/:id/coupon-check',
  ...appUser,
  couponCheckLimit,
  validate({ params: s.planParams, body: s.couponCheckBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const me = who(req);
    const b = req.body as s.CouponCheckBody;
    sendResource(res, await coupons.checkCoupon(me.userId, me.role, req.params.id!, b.code));
  }),
);

export const paymentsRouter = Router();

const requireKey = (req: Request) => {
  if (!req.get('idempotency-key')) {
    throw AppError.validation([
      {
        location: 'headers',
        path: 'Idempotency-Key',
        message: 'Send an Idempotency-Key, so a repeat never creates a second order.',
        code: 'custom',
      },
    ]);
  }
};
const orderLimit = rateLimit({ name: 'payment-order', limit: 10, windowSec: 60 });

paymentsRouter.post(
  '/orders',
  ...appUser,
  orderLimit,
  validate({ body: s.createOrderBody }),
  idempotency(),
  asyncHandler(async (req: Request, res: Response) => {
    requireKey(req);
    const me = who(req);
    sendResource(
      res,
      await orders.createOrder(me.userId, me.role, req.body as s.CreateOrderBody),
      201,
    );
  }),
);
paymentsRouter.get(
  '/orders/:id',
  ...appUser,
  validate({ params: s.orderParams }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await orders.getOrder(who(req).userId, req.params.id!)),
  ),
);

const verifyLimit = rateLimit({ name: 'payment-verify', limit: 20, windowSec: 60 });
paymentsRouter.post(
  '/orders/:id/verify',
  ...appUser,
  verifyLimit,
  validate({ params: s.orderParams, body: s.verifyBody }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(
      res,
      await payments.verifyPayment(who(req).userId, req.params.id!, req.body as s.VerifyBody),
    ),
  ),
);

/** Mounted by the admin router at /v1/admin. */
export const adminPlansRouter = Router();
const superOnly = [authenticateAdmin(), allowAdmin(['super'])];
const actor = (req: Request) => ({ adminId: requireAdmin(req).adminId, ip: req.ip ?? null });

adminPlansRouter.get(
  '/plans',
  ...superOnly,
  validate({ query: s.adminPlansQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const items = await plans.listPlansForAdmin(req.query as unknown as s.AdminPlansQuery);
    sendList(res, items, null);
  }),
);
adminPlansRouter.post(
  '/plans',
  ...superOnly,
  validate({ body: s.createPlanBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await plans.createPlan(req.body as s.CreatePlanBody, actor(req)), 201),
  ),
);
adminPlansRouter.post(
  '/plans/reorder',
  ...superOnly,
  validate({ body: s.reorderPlansBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const items = await plans.reorderPlans(req.body as s.ReorderPlansBody, actor(req));
    sendList(res, items, null);
  }),
);
adminPlansRouter.patch(
  '/plans/:id',
  ...superOnly,
  validate({ params: s.planParams, body: s.updatePlanBody }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(
      res,
      await plans.updatePlan(req.params.id!, req.body as s.UpdatePlanBody, actor(req)),
    ),
  ),
);
adminPlansRouter.post(
  '/plans/:id/archive',
  ...superOnly,
  validate({ params: s.planParams }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await plans.archivePlan(req.params.id!, actor(req))),
  ),
);
adminPlansRouter.get(
  '/coupons',
  ...superOnly,
  validate({ query: s.adminCouponsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await coupons.listCoupons(req.query as unknown as s.AdminCouponsQuery, actor(req));
    sendList(res, out.items, out.nextCursor);
  }),
);
adminPlansRouter.get(
  '/coupons/:id/redemptions',
  ...superOnly,
  validate({ params: s.couponParams, query: s.couponRedemptionsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as unknown as s.CouponRedemptionsQuery;
    const out = await coupons.listRedemptions({ ...q, couponId: req.params.id! }, actor(req));
    sendList(res, out.items, out.nextCursor);
  }),
);
adminPlansRouter.get(
  '/coupon-redemptions',
  ...superOnly,
  validate({ query: s.adminRedemptionsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await coupons.listRedemptions(
      req.query as unknown as s.AdminRedemptionsQuery,
      actor(req),
    );
    sendList(res, out.items, out.nextCursor, out.summary ? { summary: out.summary } : undefined);
  }),
);
adminPlansRouter.post(
  '/coupons',
  ...superOnly,
  validate({ body: s.createCouponBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await coupons.createCoupon(req.body as s.CreateCouponBody, actor(req)), 201),
  ),
);
adminPlansRouter.patch(
  '/coupons/:id',
  ...superOnly,
  validate({ params: s.couponParams, body: s.updateCouponBody }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(
      res,
      await coupons.updateCoupon(req.params.id!, req.body as s.UpdateCouponBody, actor(req)),
    ),
  ),
);

adminPlansRouter.get(
  '/payments',
  ...superOnly,
  validate({ query: s.adminPaymentsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await paymentsAdmin.listPayments(
      req.query as unknown as s.AdminPaymentsQuery,
      actor(req),
    );
    sendList(res, out.items, out.nextCursor, { summary: out.summary });
  }),
);
adminPlansRouter.get(
  '/payments/export.csv',
  ...superOnly,
  validate({ query: s.adminPaymentsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const csv = await paymentsAdmin.exportPaymentsCsv(
      req.query as unknown as s.AdminPaymentsQuery,
      actor(req),
    );
    res
      .status(200)
      .type('text/csv; charset=utf-8')
      .set('content-disposition', 'attachment; filename="payments.csv"')
      .set('cache-control', 'no-store')
      .send(csv);
  }),
);
adminPlansRouter.get(
  '/payments/:id',
  ...superOnly,
  validate({ params: s.orderParams }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await paymentsAdmin.viewPayment(req.params.id!, actor(req))),
  ),
);
adminPlansRouter.get(
  '/users/:id/subscriptions',
  ...superOnly,
  validate({ params: s.userParams, query: s.userSubscriptionsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await paymentsAdmin.listUserSubscriptions(
      req.params.id!,
      req.query as unknown as s.UserSubscriptionsQuery,
      actor(req),
    );
    sendList(res, out.items, out.nextCursor);
  }),
);
adminPlansRouter.post(
  '/payments/:id/refund',
  ...superOnly,
  validate({ params: s.orderParams, body: s.refundBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(
      res,
      await payments.refundPayment(req.params.id!, req.body as s.RefundBody, actor(req)),
    ),
  ),
);
