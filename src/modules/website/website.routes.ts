import { Router, type Request, type Response } from 'express';
import { isWebsiteOrigin } from '../../config/website.js';
import { AppError } from '../../lib/errors.js';
import { asyncHandler, sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { enforce } from '../../lib/rateLimit.js';
import { allowAdmin, authenticateAdmin, requireAdmin } from '../../middleware/adminAuth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import * as contact from './contact.service.js';
import * as legal from './legal.service.js';
import * as s from './website.schemas.js';

/**
 * Website (landing page):
 *   POST /v1/public/contact            contact form (no sign-in): 201 { ok: true }
 *   GET  /v1/public/legal              published legal pages
 *   GET  /v1/public/legal/:slug        one published page (Markdown + sanitised HTML)
 * Admin (/v1/admin): contact-submissions (moderator + super), legal-pages (moderator + super;
 * publish super only).
 */

export const CONTACT_LIMITS = { perHour: 5, perDay: 20 } as const;
const LEGAL_CACHE = 'public, max-age=300';

/** A browser Origin that is not the website → 403 (CORS alone only binds browsers). */
function assertWebsiteOrigin(req: Request): void {
  const origin = req.get('origin');
  if (origin && !isWebsiteOrigin(origin)) {
    throw AppError.forbidden('This form can only be sent from our website.', 'ORIGIN_NOT_ALLOWED');
  }
}

export const publicContactRouter = Router();
publicContactRouter.post(
  '/',
  asyncHandler(async (req, _res, next) => {
    assertWebsiteOrigin(req);
    // Every attempt counts (bots too), before the body is even checked.
    const ip = contact.hashIp(req.ip) ?? 'unknown';
    await enforce(
      `contact:h:${ip}`,
      CONTACT_LIMITS.perHour,
      3600,
      'Too many messages. Please try again later.',
    );
    await enforce(
      `contact:d:${ip}`,
      CONTACT_LIMITS.perDay,
      86_400,
      'Too many messages. Please try again tomorrow.',
    );
    next();
  }),
  validate({ body: s.contactBody }),
  asyncHandler(async (req: Request, res: Response) => {
    await contact.submitContact(req.body as s.ContactBody, {
      ip: req.ip ?? null,
      userAgent: req.get('user-agent') ?? null,
    });
    // Never echo what was sent; a honeypot hit gets exactly the same answer.
    sendResource(res, { ok: true }, 201);
  }),
);

export const publicLegalRouter = Router();
publicLegalRouter.get(
  '/',
  asyncHandler(async (_req: Request, res: Response) => {
    res.set('Cache-Control', LEGAL_CACHE);
    sendList(res, await legal.listPublished(), null);
  }),
);
publicLegalRouter.get(
  '/:slug',
  validate({ params: s.publicSlugParams }),
  asyncHandler(async (req: Request, res: Response) => {
    const page = await legal.getPublished(req.params.slug!);
    res.set('Cache-Control', LEGAL_CACHE);
    sendResource(res, page);
  }),
);

// -------------------------------------------------------------------------------------- admin

const editors = [authenticateAdmin(), allowAdmin(['moderator', 'super'])];
const supers = [authenticateAdmin(), allowAdmin(['super'])];
const actor = (req: Request) => ({ adminId: requireAdmin(req).adminId, ip: req.ip ?? null });

export const adminContactRouter = Router();
adminContactRouter.get(
  '/contact-submissions',
  ...editors,
  validate({ query: s.adminContactQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await contact.listSubmissions(req.query as unknown as s.AdminContactQuery);
    sendList(res, out.items, out.nextCursor);
  }),
);
adminContactRouter.get(
  '/contact-submissions/:id',
  ...editors,
  validate({ params: s.idParams }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await contact.getSubmission(req.params.id!)),
  ),
);
adminContactRouter.patch(
  '/contact-submissions/:id',
  ...editors,
  validate({ params: s.idParams, body: s.updateContactBody }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(
      res,
      await contact.updateSubmission(req.params.id!, req.body as s.UpdateContactBody, actor(req)),
    ),
  ),
);

export const adminLegalRouter = Router();
adminLegalRouter.get(
  '/legal-pages',
  ...editors,
  asyncHandler(async (_req: Request, res: Response) =>
    sendList(res, await legal.adminList(), null),
  ),
);
adminLegalRouter.post(
  '/legal-pages',
  ...editors,
  validate({ body: s.createLegalBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await legal.createPage(req.body as s.CreateLegalBody, actor(req)), 201),
  ),
);
adminLegalRouter.get(
  '/legal-pages/:slug',
  ...editors,
  validate({ params: s.slugParams }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await legal.adminGet(req.params.slug!)),
  ),
);
adminLegalRouter.get(
  '/legal-pages/:slug/versions/:version',
  ...editors,
  validate({ params: s.versionParams }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await legal.adminGetVersion(req.params.slug!, Number(req.params.version))),
  ),
);
adminLegalRouter.put(
  '/legal-pages/:slug',
  ...editors,
  validate({ params: s.slugParams, body: s.saveLegalBody }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(
      res,
      await legal.saveDraft(req.params.slug!, req.body as s.SaveLegalBody, actor(req)),
    ),
  ),
);
adminLegalRouter.post(
  '/legal-pages/:slug/publish',
  ...supers,
  validate({ params: s.slugParams }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await legal.publishPage(req.params.slug!, actor(req))),
  ),
);
adminLegalRouter.delete(
  '/legal-pages/:slug',
  ...editors,
  validate({ params: s.slugParams }),
  asyncHandler(async (req: Request, res: Response) => {
    await legal.deletePage(req.params.slug!, actor(req));
    sendNoContent(res);
  }),
);
