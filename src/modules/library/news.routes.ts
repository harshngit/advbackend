import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { exactObject } from '../../lib/exactObject.js';
import { asyncHandler, sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { optionalLine, requiredLine } from '../../lib/plainText.js';
import { allowAdmin, authenticateAdmin, requireAdmin } from '../../middleware/adminAuth.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import * as app from './news.app.js';
import { importStatus, loadFilters, runGnewsImport, saveFilters } from './news.gnews.js';

// --- Schemas ---------------------------------------------------------------------------------

export const listNewsQuery = z
  .object({
    cursor: z.string().max(400).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    category: z.enum(app.NEWS_APP_CATEGORIES).optional(),
  })
  .strict();
export const newsIdParams = z.object({ id: z.string().uuid() }).strict();

const word = z.string().trim().toLowerCase().min(2).max(60);
const wordList = z.array(word).max(500);
export const newsFiltersBody = exactObject(
  {
    keywords: wordList.min(1).optional(),
    politicsKeywords: wordList.optional(),
    sportsKeywords: wordList.optional(),
    allowedPhrases: wordList.optional(),
    blockedWords: wordList.optional(),
    trustedPublishers: z.array(z.string().trim().toLowerCase().min(3).max(253)).max(200).optional(),
  },
  { atLeastOne: true },
);
export const blockPublisherBody = exactObject({
  host: z.string().trim().min(3).max(300),
  reason: optionalLine(300, 'Reason'),
});
export const unblockPublisherQuery = z.object({ host: z.string().trim().min(3).max(300) }).strict();
export const takedownBody = exactObject({ reason: requiredLine(300, 'Reason') });

// --- App: /v1/legal-news (any signed-in user) ------------------------------------------------

export const legalNewsRouter = Router();
const anyUser = [authenticate(), allow(['client', 'advocate'])];

legalNewsRouter.get(
  '/',
  ...anyUser,
  validate({ query: listNewsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await app.listNews(req.query as unknown as app.ListNewsQuery);
    sendList(res, out.items, out.nextCursor);
  }),
);
legalNewsRouter.get(
  '/:id',
  ...anyUser,
  validate({ params: newsIdParams }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await app.getNews(req.params.id!)),
  ),
);

// --- Admin: /v1/admin/legal-news (moderator + super; import: super) --------------------------

export const adminLegalNewsRouter = Router();
const mods = [authenticateAdmin(), allowAdmin(['moderator', 'super'])];
const supers = [authenticateAdmin(), allowAdmin(['super'])];
const actor = (req: Request) => ({ adminId: requireAdmin(req).adminId, ip: req.ip ?? null });

adminLegalNewsRouter.get(
  '/status',
  ...mods,
  asyncHandler(async (_req: Request, res: Response) => sendResource(res, await importStatus())),
);
adminLegalNewsRouter.post(
  '/import',
  ...supers,
  idempotency({ scope: 'admin' }),
  asyncHandler(async (_req: Request, res: Response) => sendResource(res, await runGnewsImport())),
);
adminLegalNewsRouter.get(
  '/filters',
  ...mods,
  asyncHandler(async (_req: Request, res: Response) => {
    const { blockedPublishers: _b, ...lists } = await loadFilters();
    sendResource(res, lists);
  }),
);
adminLegalNewsRouter.put(
  '/filters',
  ...mods,
  validate({ body: newsFiltersBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const b = req.body as z.infer<typeof newsFiltersBody>;
    const { blockedPublishers: _b, ...lists } = await saveFilters(b, actor(req).adminId);
    sendResource(res, lists);
  }),
);
adminLegalNewsRouter.get(
  '/publishers/blocked',
  ...mods,
  asyncHandler(async (_req: Request, res: Response) =>
    sendResource(res, { items: await app.listBlockedPublishers() }),
  ),
);
adminLegalNewsRouter.post(
  '/publishers/blocked',
  ...mods,
  validate({ body: blockPublisherBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(
      res,
      await app.blockPublisher(req.body as z.infer<typeof blockPublisherBody>, actor(req)),
      201,
    ),
  ),
);
adminLegalNewsRouter.delete(
  '/publishers/blocked',
  ...mods,
  validate({ query: unblockPublisherQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    await app.unblockPublisher(String(req.query.host), actor(req));
    sendNoContent(res);
  }),
);
adminLegalNewsRouter.post(
  '/:id/takedown',
  ...mods,
  validate({ params: newsIdParams, body: takedownBody }),
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(
      res,
      await app.takedownNews(
        req.params.id!,
        (req.body as z.infer<typeof takedownBody>).reason,
        actor(req),
      ),
    ),
  ),
);
