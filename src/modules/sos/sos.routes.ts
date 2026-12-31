import { Router, type Request, type Response } from 'express';
import { SOS } from '../../config/sos.js';
import { asyncHandler, sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { rateLimit } from '../../lib/rateLimit.js';
import { allowAdmin, authenticateAdmin, requireAdmin } from '../../middleware/adminAuth.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import * as admin from './sos.admin.js';
import * as calls from './sos.calls.js';
import * as contacts from './sos.contacts.js';
import * as message from './sos.message.js';
import * as responder from './sos.responder.js';
import * as s from './sos.schemas.js';
import * as service from './sos.service.js';

/**
 * Mounted at /v1/sos (plans/11-sos.md §3). Requester routes: roles in SOS_RAISE_ROLES (default
 * client). Responder routes: verified advocates. Every incident route checks access itself (404
 * when the caller is not part of it).
 */
export const sosRouter = Router();

type P = Request<Record<string, string>>;
const me = (req: Request) => requireAuth(req).userId;
const q = <T>(req: Request) => req.query as unknown as T;
const raiser = [authenticate(), allow([...SOS.raiseRoles])];
const anyone = [authenticate(), allow('any')];
const responderOnly = [authenticate(), allow(['advocate'], { verified: true })];
const byUser = (name: string, limit: number) =>
  rateLimit({ name, limit, windowSec: 60, key: (req) => req.auth?.userId });
const id = { params: s.idParams };

// --- Raise (X-Refresh-Token accepted when the access token has expired; spec §3) -------------
sosRouter.post(
  '/',
  authenticate({ refreshTokenFallback: true }),
  allow([...SOS.raiseRoles]),
  validate({ body: s.createSosBody }),
  idempotency(),
  asyncHandler(async (req: Request, res: Response) => {
    const auth = requireAuth(req);
    sendResource(res, await service.create(auth, req.body as s.CreateSosBody), 201);
  }),
);

// --- Static paths first --------------------------------------------------------------------------
sosRouter.get(
  '/active',
  ...raiser,
  asyncHandler(async (req: Request, res: Response) => {
    const out = await service.active(me(req));
    if (out) sendResource(res, out);
    else sendNoContent(res);
  }),
);
sosRouter.get(
  '/incoming',
  ...responderOnly,
  asyncHandler(async (req: Request, res: Response) => {
    const out = await responder.incoming(me(req));
    sendList(res, out.items, out.nextCursor);
  }),
);
sosRouter.get(
  '/history',
  ...anyone,
  validate({ query: s.historyQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await service.history(me(req), q<s.HistoryQuery>(req));
    sendList(res, out.items, out.nextCursor, { stats: out.stats });
  }),
);
sosRouter.get(
  '/settings',
  ...raiser,
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await service.getSettings(me(req))),
  ),
);
sosRouter.put(
  '/settings',
  ...raiser,
  validate({ body: s.settingsBody }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await service.putSettings(me(req), req.body as s.SettingsBody)),
  ),
);

// --- Trusted contacts (requester side) ------------------------------------------------------------
sosRouter.get(
  '/contacts',
  ...raiser,
  asyncHandler(async (req: Request, res: Response) => {
    const out = await contacts.list(me(req));
    sendList(res, out.items, out.nextCursor);
  }),
);
sosRouter.post(
  '/contacts',
  ...raiser,
  validate({ body: s.contactBody }),
  idempotency(),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await contacts.create(me(req), req.body as s.ContactBody), 201),
  ),
);
sosRouter.put(
  '/contacts/order',
  ...raiser,
  validate({ body: s.orderBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await contacts.reorder(me(req), (req.body as { ids: string[] }).ids);
    sendList(res, out.items, out.nextCursor);
  }),
);
sosRouter.patch(
  '/contacts/:id',
  ...raiser,
  validate({ ...id, body: s.patchContactBody }),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(
      res,
      await contacts.patch(me(req), req.params.id!, req.body as s.PatchContactBody),
    ),
  ),
);
sosRouter.delete(
  '/contacts/:id',
  ...raiser,
  validate(id),
  asyncHandler(async (req: P, res: Response) => {
    await contacts.remove(me(req), req.params.id!);
    sendNoContent(res);
  }),
);
sosRouter.post(
  '/contacts/:id/invite',
  ...raiser,
  validate(id),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(res, await contacts.invite(me(req), req.params.id!)),
  ),
);
sosRouter.post(
  '/contacts/:id/confirm-link',
  ...raiser,
  validate({ ...id, body: s.confirmLinkBody }),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(
      res,
      await contacts.confirmLink(
        me(req),
        req.params.id!,
        (req.body as { confirm: boolean }).confirm,
      ),
    ),
  ),
);

// --- Trusted contacts (the invited person) -------------------------------------------------------
sosRouter.get(
  '/contact-invites',
  ...anyone,
  asyncHandler(async (req: Request, res: Response) => {
    const out = await contacts.myInvites(me(req));
    sendList(res, out.items, out.nextCursor);
  }),
);
sosRouter.post(
  '/contact-invites/:id/accept',
  ...anyone,
  validate(id),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(res, await contacts.acceptInvite(me(req), req.params.id!)),
  ),
);
sosRouter.post(
  '/contact-invites/:id/decline',
  ...anyone,
  validate(id),
  asyncHandler(async (req: P, res: Response) => {
    await contacts.declineInvite(me(req), req.params.id!);
    sendNoContent(res);
  }),
);

// --- One incident --------------------------------------------------------------------------------
sosRouter.get(
  '/:id',
  ...anyone,
  validate(id),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(res, await service.get(me(req), req.params.id!)),
  ),
);
sosRouter.get(
  '/:id/report',
  ...anyone,
  validate(id),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(res, await service.report(me(req), req.params.id!)),
  ),
);
sosRouter.post(
  '/:id/send-now',
  ...raiser,
  validate(id),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(res, await service.sendNow(me(req), req.params.id!)),
  ),
);
sosRouter.post(
  '/:id/cancel',
  ...raiser,
  validate({ ...id, body: s.cancelBody }),
  asyncHandler(async (req: P, res: Response) => {
    await service.cancel(me(req), req.params.id!, (req.body as { reason?: string }).reason);
    sendNoContent(res);
  }),
);
sosRouter.post(
  '/:id/resolve',
  ...raiser,
  validate({ ...id, body: s.resolveBody }),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(res, await service.resolve(me(req), req.params.id!)),
  ),
);
sosRouter.post(
  '/:id/location',
  ...anyone,
  byUser('sos-location', 60),
  validate({ ...id, body: s.locationBody }),
  asyncHandler(async (req: P, res: Response) => {
    await service.recordLocations(me(req), req.params.id!, (req.body as s.LocationBody).points);
    sendNoContent(res);
  }),
);

// --- SOS message (text, audio, photos, video): set by the requester, read by them and accepted responders ---
sosRouter.post(
  '/:id/message',
  ...raiser,
  byUser('sos-message', 20),
  validate({ ...id, body: s.sosMessageBody }),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(
      res,
      await message.setMessage(me(req), req.params.id!, req.body as s.SosMessageBody),
    ),
  ),
);
sosRouter.post(
  '/:id/message/images',
  ...raiser,
  byUser('sos-message', 20),
  validate({ ...id, body: s.sosImageBody }),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(
      res,
      await message.addImage(me(req), req.params.id!, (req.body as { fileId: string }).fileId),
    ),
  ),
);
sosRouter.delete(
  '/:id/message/images/:fileId',
  ...raiser,
  byUser('sos-message', 20),
  validate({ params: s.sosImageParams }),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(res, await message.removeImage(me(req), req.params.id!, req.params.fileId!)),
  ),
);
sosRouter.get(
  '/:id/message',
  ...anyone,
  validate(id),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(res, await message.getMessage(me(req), req.params.id!)),
  ),
);

// --- Responder -----------------------------------------------------------------------------------
sosRouter.get(
  '/:id/brief',
  ...responderOnly,
  validate(id),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(res, await responder.getBrief(me(req), req.params.id!)),
  ),
);
const responderAction = (
  path: string,
  fn: (userId: string, incidentId: string, body: Record<string, unknown>) => Promise<unknown>,
  body?: Parameters<typeof validate>[0]['body'],
  respond: 'json' | 'none' = 'none',
) =>
  sosRouter.post(
    `/:id/${path}`,
    ...responderOnly,
    validate({ ...id, ...(body && { body }) }),
    asyncHandler(async (req: P, res: Response) => {
      const out = await fn(me(req), req.params.id!, (req.body ?? {}) as Record<string, unknown>);
      if (respond === 'json') sendResource(res, out);
      else sendNoContent(res);
    }),
  );
responderAction('seen', (u, i) => responder.seen(u, i));
responderAction('accept', (u, i) => responder.accept(u, i), undefined, 'json');
responderAction(
  'decline',
  (u, i, b) => responder.decline(u, i, b.reason as string | undefined),
  s.reasonBody,
);
responderAction(
  'status',
  (u, i, b) => responder.setStatus(u, i, b as unknown as s.StatusBody),
  s.statusBody,
  'json',
);
responderAction(
  'withdraw',
  (u, i, b) => responder.withdraw(u, i, b.reason as string | undefined),
  s.reasonBody,
);
responderAction(
  'false-alert',
  (u, i, b) => responder.reportFalseAlert(u, i, b.note as string | undefined),
  s.falseAlertBody,
);

// --- Call control (requester ↔ one accepted responder) ------------------------------------------
sosRouter.post(
  '/:id/calls',
  ...anyone,
  validate({ ...id, body: s.startCallBody }),
  idempotency(),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(
      res,
      await calls.startCall(me(req), req.params.id!, (req.body as { calleeId?: string }).calleeId),
      201,
    ),
  ),
);
const callParams = { params: s.callParams };
sosRouter.get(
  '/:id/calls/:callId',
  ...anyone,
  validate(callParams),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(res, await calls.getCall(me(req), req.params.id!, req.params.callId!)),
  ),
);
for (const [path, fn] of [
  ['answer', calls.answer],
  ['decline', calls.decline],
  ['end', calls.end],
] as const) {
  sosRouter.post(
    `/:id/calls/:callId/${path}`,
    ...anyone,
    validate(callParams),
    asyncHandler(async (req: P, res: Response) =>
      sendResource(res, await fn(me(req), req.params.id!, req.params.callId!)),
    ),
  );
}

// ---------------------------------------------------------------------------------------------
// Admin: mounted by the admin router at /v1/admin (IP allow-list already applied there).
// ---------------------------------------------------------------------------------------------
export const adminSosRouter = Router();
const mod = [authenticateAdmin(), allowAdmin(['moderator', 'super'])];
const actor = (req: Request) => ({ adminId: requireAdmin(req).adminId, ip: req.ip ?? null });

adminSosRouter.get(
  '/sos',
  ...mod,
  validate({ query: s.adminListQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await admin.list(q<s.AdminListQuery>(req));
    sendList(res, out.items, out.nextCursor);
  }),
);
adminSosRouter.get(
  '/sos/:id',
  ...mod,
  validate(id),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(res, await admin.view(req.params.id!, actor(req))),
  ),
);
adminSosRouter.post(
  '/sos/:id/close',
  ...mod,
  validate({ ...id, body: s.adminReasonBody }),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(
      res,
      await admin.close(req.params.id!, (req.body as { reason: string }).reason, actor(req)),
    ),
  ),
);
adminSosRouter.post(
  '/sos/:id/false-alert/review',
  ...mod,
  validate({ ...id, body: s.reviewBody }),
  asyncHandler(async (req: P, res: Response) => {
    const b = req.body as { decision: 'confirm' | 'dismiss'; note?: string };
    sendResource(res, await admin.reviewFalseAlert(req.params.id!, b.decision, b.note, actor(req)));
  }),
);
const userParams = { params: s.userIdParams };
adminSosRouter.post(
  '/users/:id/sos-suspend',
  ...mod,
  validate({ ...userParams, body: s.adminReasonBody }),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(
      res,
      await admin.setSuspended(
        req.params.id!,
        true,
        (req.body as { reason: string }).reason,
        actor(req),
      ),
    ),
  ),
);
adminSosRouter.post(
  '/users/:id/sos-unsuspend',
  ...mod,
  validate({ ...userParams, body: s.adminReasonBody }),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(
      res,
      await admin.setSuspended(
        req.params.id!,
        false,
        (req.body as { reason: string }).reason,
        actor(req),
      ),
    ),
  ),
);
adminSosRouter.post(
  '/users/:id/sos-limit-lift',
  ...mod,
  validate(userParams),
  asyncHandler(async (req: P, res: Response) =>
    sendResource(res, await admin.liftLimit(req.params.id!, actor(req))),
  ),
);
