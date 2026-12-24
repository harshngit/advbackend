import { Router, type Request, type Response } from 'express';
import { asyncHandler, sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { allowAdmin, authenticateAdmin, requireAdmin } from '../../middleware/adminAuth.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import * as s from './library.schemas.js';
import * as lib from './library.service.js';

/** Mounted at /v1/updates and /v1/bookmarks (Module 20a). Any signed-in app user. */
export const updatesRouter = Router();
export const bookmarksRouter = Router();
const anyUser = [authenticate(), allow(['client', 'advocate'])];
const me = (req: Request) => requireAuth(req).userId;

updatesRouter.get(
  '/',
  ...anyUser,
  validate({ query: s.listUpdatesQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await lib.listUpdates(me(req), req.query as unknown as s.ListUpdatesQuery);
    sendList(res, out.items, out.nextCursor);
  }),
);
updatesRouter.get(
  '/home',
  ...anyUser,
  asyncHandler(async (req: Request, res: Response) => {
    const out = await lib.listUpdates(me(req), { limit: 3 });
    sendResource(res, { items: out.items });
  }),
);
updatesRouter.get(
  '/:id',
  ...anyUser,
  validate({ params: s.idParams }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await lib.getUpdate(me(req), req.params.id!)),
  ),
);

bookmarksRouter.get(
  '/',
  ...anyUser,
  validate({ query: s.bookmarksQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await lib.listBookmarks(me(req), req.query as unknown as s.BookmarksQuery);
    sendList(res, out.items, out.nextCursor);
  }),
);
bookmarksRouter.post(
  '/',
  ...anyUser,
  validate({ body: s.bookmarkBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await lib.addBookmark(me(req), req.body as s.BookmarkBody);
    sendResource(res, out.item, out.created ? 201 : 200);
  }),
);
bookmarksRouter.delete(
  '/',
  ...anyUser,
  validate({ body: s.bookmarkBody }),
  asyncHandler(async (req: Request, res: Response) => {
    await lib.removeBookmark(me(req), req.body as s.BookmarkBody);
    sendNoContent(res);
  }),
);

/**
 * Mounted by the admin router at /v1/admin, audited. Module 20d: blogs (editorial) by every admin
 * role, each their own (super: all; checked in the service); news review by moderator + super.
 */
export const adminLibraryRouter = Router();
const editors = [authenticateAdmin(), allowAdmin(['moderator', 'super'])];
const writers = [authenticateAdmin(), allowAdmin(['verifier', 'moderator', 'super'])];
const actor = (req: Request) => {
  const a = requireAdmin(req);
  return { adminId: a.adminId, roles: a.roles, ip: req.ip ?? null };
};
const byId = { params: s.idParams };

adminLibraryRouter.get(
  '/updates',
  ...writers,
  validate({ query: s.adminUpdatesQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await lib.adminList(req.query as unknown as s.AdminUpdatesQuery, actor(req));
    sendList(res, out.items, out.nextCursor);
  }),
);
adminLibraryRouter.post(
  '/updates',
  ...writers,
  validate({ body: s.createUpdateBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await lib.createUpdate(req.body as s.CreateUpdateBody, actor(req)), 201),
  ),
);
adminLibraryRouter.get(
  '/updates/:id',
  ...writers,
  validate(byId),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await lib.adminGet(req.params.id!, actor(req))),
  ),
);
adminLibraryRouter.patch(
  '/updates/:id',
  ...writers,
  validate({ ...byId, body: s.updateUpdateBody }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(
      res,
      await lib.editUpdate(req.params.id!, req.body as s.UpdateUpdateBody, actor(req)),
    ),
  ),
);
adminLibraryRouter.delete(
  '/updates/:id',
  ...writers,
  validate(byId),
  asyncHandler(async (req: Request, res: Response) => {
    await lib.deleteUpdate(req.params.id!, actor(req));
    sendNoContent(res);
  }),
);
adminLibraryRouter.get(
  '/updates/:id/revisions',
  ...writers,
  validate(byId),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, { items: await lib.listRevisions(req.params.id!, actor(req)) }),
  ),
);
adminLibraryRouter.post(
  '/updates/:id/publish',
  ...writers,
  validate({ ...byId, body: s.publishBody }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(
      res,
      await lib.publishUpdate(req.params.id!, req.body as s.PublishBody, actor(req)),
    ),
  ),
);
for (const [path, to] of [
  ['archive', 'archived'],
  ['unpublish', 'draft'],
] as const) {
  adminLibraryRouter.post(
    `/updates/:id/${path}`,
    ...writers,
    validate(byId),
    asyncHandler(async (req: Request, res: Response) =>
      sendResource(res, await lib.setStatus(req.params.id!, to, actor(req))),
    ),
  );
}
// Module 20c: imported news, pending → approved (published) / rejected. Never sends a push.
adminLibraryRouter.post(
  '/updates/approve-bulk',
  ...editors,
  validate({ body: s.approveBulkBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(async (req: Request, res: Response) => {
    const b = req.body as s.ApproveBulkBody;
    sendResource(
      res,
      await lib.reviewNewsBulk(b.ids, { to: 'published', category: b.category }, actor(req)),
    );
  }),
);
adminLibraryRouter.post(
  '/updates/reject-bulk',
  ...editors,
  validate({ body: s.rejectBulkBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(async (req: Request, res: Response) => {
    const b = req.body as s.RejectBulkBody;
    sendResource(
      res,
      await lib.reviewNewsBulk(
        b.ids,
        { to: 'rejected', reason: b.reason ?? undefined },
        actor(req),
      ),
    );
  }),
);
adminLibraryRouter.post(
  '/updates/:id/approve',
  ...editors,
  validate({ ...byId, body: s.approveBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const b = req.body as s.ApproveBody;
    sendResource(
      res,
      await lib.reviewNews(req.params.id!, { to: 'published', category: b.category }, actor(req)),
    );
  }),
);
adminLibraryRouter.post(
  '/updates/:id/reject',
  ...editors,
  validate({ ...byId, body: s.rejectBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const b = req.body as s.RejectBody;
    sendResource(
      res,
      await lib.reviewNews(
        req.params.id!,
        { to: 'rejected', reason: b.reason ?? undefined },
        actor(req),
      ),
    );
  }),
);
adminLibraryRouter.post(
  '/files/uploads',
  ...writers,
  validate({ body: s.adminUploadBody }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await lib.createAdminUpload(req.body as s.AdminUploadBody, actor(req)), 201),
  ),
);
adminLibraryRouter.post(
  '/files/:id/complete',
  ...writers,
  validate(byId),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await lib.completeAdminUpload(req.params.id!)),
  ),
);
