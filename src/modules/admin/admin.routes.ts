import { Router } from 'express';
import { adminCourtRequestsRouter } from '../courts/court-requests.routes.js';
import { adminCourtsRouter } from '../courts/courts.admin.routes.js';
import { adminLiveStreamsRouter } from '../court-data/live-streams.js';
import { adminLiveListRouter } from '../court-data/live-links.js';
import { adminStreamDiscoveryRouter } from '../court-data/stream-discovery.js';
import { adminDirectoryRouter } from '../court-data/judges.js';
import { adminCourtDataRouter } from '../court-data/court-data.admin.js';
import { adminLimitationRouter } from '../limitation/limitation.routes.js';
import { env } from '../../config/env.js';
import { asyncHandler } from '../../lib/http.js';
import { rateLimit } from '../../lib/rateLimit.js';
import { adminIpAllowlist, allowAdmin, authenticateAdmin } from '../../middleware/adminAuth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import * as ac from '../admin-auth/admin-auth.controller.js';
import * as as from '../admin-auth/admin-auth.schemas.js';
import * as nc from '../notifications/notifications.admin.js';
import * as ns from '../notifications/notifications.schemas.js';
import { adminCareersRouter } from '../careers/careers.routes.js';
import { adminCreditsRouter } from '../credits/credits.routes.js';
import { adminPlansRouter } from '../billing/plans.routes.js';
import { adminLibraryRouter } from '../library/library.routes.js';
import { adminLegalNewsRouter } from '../library/news.routes.js';
import { adminReportsRouter } from '../reports/reports.routes.js';
import { adminSosRouter } from '../sos/sos.routes.js';
import { adminContactRouter, adminLegalRouter } from '../website/website.routes.js';
import * as c from './admin.controller.js';
import * as s from './admin.schemas.js';

/**
 * Mounted at /v1/admin. Every route: IP allow-list first (ADMIN_IP_ALLOWLIST), then an ADMIN token
 * (audience advo360-admin; app tokens are refused) and a role check.
 *
 *   verifier: the review queue, submissions + documents, approve / reject
 *   super:    everything (suspend / reinstate, audit log, admin accounts)
 *   moderator: nothing here yet (reports, posts, jobs come with later modules)
 */
export const adminRouter = Router();
adminRouter.use(adminIpAllowlist);

const authIpLimit = rateLimit({
  name: 'admin-auth-ip',
  limit: env.AUTH_IP_LIMIT_PER_MIN,
  windowSec: 60,
});
const refreshLimit = rateLimit({ name: 'admin-refresh', limit: 30, windowSec: 60 });

// Sign-in (no admin token yet)
adminRouter.post(
  '/auth/login',
  authIpLimit,
  validate({ body: as.adminLoginBody }),
  asyncHandler(ac.login),
);
// Two-step verification is off for now (ADMIN_MFA_REQUIRED in admin-auth.service.ts). To turn it
// on, set that flag to true and uncomment these two routes (and their OpenAPI entries).
// adminRouter.post(
//   '/auth/mfa/setup',
//   authIpLimit,
//   validate({ body: as.mfaSetupBody }),
//   asyncHandler(ac.mfaSetup),
// );
// Two-step verification is off for now (ADMIN_MFA_REQUIRED in admin-auth.service.ts). To turn it
// on, set that flag to true and uncomment these two routes (and their OpenAPI entries).
// adminRouter.post(
//   '/auth/mfa/verify',
//   authIpLimit,
//   validate({ body: as.mfaVerifyBody }),
//   asyncHandler(ac.mfaVerify),
// );
adminRouter.post(
  '/auth/refresh',
  refreshLimit,
  validate({ body: as.adminRefreshBody }),
  asyncHandler(ac.refresh),
);
// Forgot password (TEMPORARY, no OTP / email yet: the reset token comes back in the response).
adminRouter.post(
  '/auth/password/forgot',
  authIpLimit,
  validate({ body: as.adminForgotPasswordBody }),
  asyncHandler(ac.forgotPassword),
);
adminRouter.post(
  '/auth/password/reset',
  authIpLimit,
  validate({ body: as.adminResetPasswordBody }),
  asyncHandler(ac.resetPassword),
);
adminRouter.post('/auth/logout', validate({ body: as.adminRefreshBody }), asyncHandler(ac.logout));

adminRouter.use(adminSosRouter);
adminRouter.use(adminReportsRouter);
adminRouter.use(adminCareersRouter);
adminRouter.use(adminCreditsRouter);
adminRouter.use(adminPlansRouter);
adminRouter.use(adminLibraryRouter);
adminRouter.use('/legal-news', adminLegalNewsRouter);

const anyAdmin = [authenticateAdmin(), allowAdmin(['verifier', 'moderator', 'super'])];
const reviewer = [authenticateAdmin(), allowAdmin(['verifier', 'super'])];
const superOnly = [authenticateAdmin(), allowAdmin(['super'])];

adminRouter.post(
  '/auth/password',
  authIpLimit,
  ...anyAdmin,
  validate({ body: as.changePasswordBody }),
  asyncHandler(ac.changePassword),
);
adminRouter.get('/me', ...anyAdmin, asyncHandler(ac.me));

// Verification review
adminRouter.get(
  '/verifications',
  ...reviewer,
  validate({ query: s.verificationsQuery }),
  asyncHandler(c.listVerifications),
);
adminRouter.get(
  '/verifications/:id',
  ...reviewer,
  validate({ params: s.idParams }),
  asyncHandler(c.getVerification),
);
adminRouter.get(
  '/verifications/:id/files/:fileId/url',
  ...reviewer,
  validate({ params: s.fileLinkParams }),
  asyncHandler(c.fileLink),
);
adminRouter.post(
  '/verifications/:id/start-review',
  ...reviewer,
  validate({ params: s.idParams, body: s.startReviewBody }),
  asyncHandler(c.startReview),
);
adminRouter.post(
  '/verifications/:id/approve',
  ...reviewer,
  validate({ params: s.idParams, body: s.approveBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(c.approve),
);
adminRouter.post(
  '/verifications/:id/reject',
  ...reviewer,
  validate({ params: s.idParams, body: s.rejectBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(c.reject),
);

// Advocates
adminRouter.get(
  '/advocates/:id',
  ...reviewer,
  validate({ params: s.idParams }),
  asyncHandler(c.getAdvocate),
);
adminRouter.post(
  '/advocates/:id/suspend',
  ...superOnly,
  validate({ params: s.idParams, body: s.suspendBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(c.suspend),
);
adminRouter.post(
  '/advocates/:id/reinstate',
  ...superOnly,
  validate({ params: s.idParams }),
  idempotency({ scope: 'admin' }),
  asyncHandler(c.reinstate),
);

// App users (clients + advocates): any admin role, read-only, audited
adminRouter.get(
  '/users',
  ...anyAdmin,
  validate({ query: s.usersQuery }),
  asyncHandler(c.listUsers),
);
adminRouter.post(
  '/users/bulk-delete',
  ...anyAdmin,
  validate({ body: s.bulkDeleteUsersBody }),
  asyncHandler(c.bulkDeleteUsers),
);
adminRouter.delete(
  '/users/:id',
  ...anyAdmin,
  validate({ params: s.idParams }),
  asyncHandler(c.deleteUser),
);
adminRouter.post(
  '/users/:id/restore',
  ...anyAdmin,
  validate({ params: s.idParams }),
  idempotency({ scope: 'admin' }),
  asyncHandler(c.restoreUser),
);

// Audit log + admin accounts (super)
adminRouter.get(
  '/audit-logs',
  ...superOnly,
  validate({ query: s.auditLogsQuery }),
  asyncHandler(c.auditLogs),
);
adminRouter.get('/admins', ...superOnly, asyncHandler(ac.listAdmins));

// Admin's own notifications (any admin role; own rows only)
adminRouter.get(
  '/notifications',
  ...anyAdmin,
  validate({ query: ns.listQuery }),
  asyncHandler(nc.listAdminNotifications),
);
adminRouter.get('/notifications/unread-count', ...anyAdmin, asyncHandler(nc.adminUnreadCount));
adminRouter.post(
  '/notifications/read',
  ...anyAdmin,
  validate({ body: ns.readBody }),
  asyncHandler(nc.markAdminRead),
);

// Background jobs + test push (Module 9, super)
adminRouter.get('/jobs', ...superOnly, asyncHandler(nc.listJobs));
adminRouter.post(
  '/notifications/test',
  ...superOnly,
  validate({ body: nc.testPushBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(nc.testPush),
);
adminRouter.post(
  '/admins',
  ...superOnly,
  validate({ body: as.createAdminBody }),
  // No Idempotency-Key here on purpose: a stored response would keep the one-time password in the
  // database for 24 h. The unique email already makes a retry safe (409 ADMIN_EXISTS).
  asyncHandler(ac.createAdmin),
);
adminRouter.patch(
  '/admins/:id',
  ...superOnly,
  validate({ params: as.adminIdParams, body: as.updateAdminRolesBody }),
  asyncHandler(ac.updateAdminRoles),
);
adminRouter.post(
  '/admins/:id/disable',
  ...superOnly,
  validate({ params: as.adminIdParams }),
  asyncHandler(ac.disableAdmin),
);
// Off with two-step verification (see above):
// adminRouter.post(
//   '/admins/:id/reset-mfa',
//   ...superOnly,
//   validate({ params: as.adminIdParams }),
//   asyncHandler(ac.resetMfa),
// );

// Court directory + holidays (moderator, super).
adminRouter.use(adminCourtsRouter);
adminRouter.use(adminCourtRequestsRouter);
adminRouter.use(adminCourtDataRouter);
adminRouter.use(adminLiveListRouter);
adminRouter.use(adminStreamDiscoveryRouter);
adminRouter.use(adminLiveStreamsRouter);
adminRouter.use(adminDirectoryRouter);
adminRouter.use(adminLimitationRouter);
adminRouter.use(adminContactRouter);
adminRouter.use(adminLegalRouter);
