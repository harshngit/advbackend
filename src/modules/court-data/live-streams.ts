import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { exactObject } from '../../lib/exactObject.js';
import { asyncHandler, sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { allowAdmin, authenticateAdmin, requireAdmin } from '../../middleware/adminAuth.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import { insertAudit } from '../audit/audit.repo.js';

/**
 * Module 17-4: official live-stream links of a court. Admins add them by hand; only https links on
 * *.gov.in / *.nic.in, or a YouTube channel the admin confirms is the court's official one
 * (`officialYoutube: true`, audited). The app lists the active links of a court (advocates only).
 *   GET  /v1/courts/:id/live-streams
 *   GET / POST /v1/admin/court-live-streams, PATCH / DELETE /v1/admin/court-live-streams/:id
 */
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be']);
export type StreamKind = 'gov' | 'nic' | 'youtube' | 'web';

const linkRefused = (message: string) =>
  AppError.validation([{ location: 'body', path: 'url', message, code: 'custom' }]);

/** The kind of an allowed link, or a 400 naming why it is refused. */
export function streamKind(raw: string, officialYoutube: boolean): StreamKind {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw linkRefused('Enter a full link starting with https://');
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) {
    throw linkRefused('Only plain https:// links are allowed.');
  }
  const host = u.hostname.toLowerCase();
  if (host.endsWith('.gov.in')) return 'gov';
  if (host.endsWith('.nic.in')) return 'nic';
  if (YOUTUBE_HOSTS.has(host)) {
    if (!officialYoutube) {
      throw linkRefused(
        "A YouTube link is allowed only for the court's official channel: confirm it with officialYoutube.",
      );
    }
    return 'youtube';
  }
  throw linkRefused(
    'Only official court links: *.gov.in, *.nic.in or the official YouTube channel.',
  );
}

const COLS = [
  's.id',
  's.court_id',
  's.title',
  's.url',
  's.kind',
  's.is_active',
  's.sort_order',
  's.created_at',
  's.updated_at',
] as const;

const RET = [
  'id',
  'court_id',
  'title',
  'url',
  'kind',
  'is_active',
  'sort_order',
  'created_at',
  'updated_at',
] as const;

type Row = {
  id: string;
  court_id: string;
  title: string;
  url: string;
  kind: string;
  is_active: boolean;
  sort_order: number;
  created_at: Date;
  updated_at: Date;
};

const appItem = (r: Row) => ({
  id: r.id,
  courtId: r.court_id,
  title: r.title,
  url: r.url,
  kind: r.kind as StreamKind,
  sortOrder: r.sort_order,
});
const adminItem = (r: Row) => ({
  ...appItem(r),
  isActive: r.is_active,
  createdAt: new Date(r.created_at).toISOString(),
  updatedAt: new Date(r.updated_at).toISOString(),
});

// --- Schemas ------------------------------------------------------------------------------------
export const courtParams = z.object({ id: z.string().uuid() }).strict();
export const streamParams = z.object({ id: z.string().uuid() }).strict();
const title = z.string().trim().min(1).max(120);
const url = z.string().trim().min(1).max(500);
export const createStreamBody = exactObject({
  courtId: z.string().uuid(),
  title,
  url,
  sortOrder: z.number().int().min(0).max(1000).optional(),
  isActive: z.boolean().optional(),
  officialYoutube: z.boolean().optional(),
});
export const updateStreamBody = exactObject(
  {
    title: title.optional(),
    url: url.optional(),
    sortOrder: z.number().int().min(0).max(1000).optional(),
    isActive: z.boolean().optional(),
    officialYoutube: z.boolean().optional(),
  },
  { atLeastOne: true },
);
export const adminStreamsQuery = z
  .object({
    courtId: z.string().uuid().optional(),
    cursor: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

const baseItem = z.object({
  id: z.string().uuid(),
  courtId: z.string().uuid(),
  title: z.string(),
  url: z.string(),
  kind: z
    .enum(['gov', 'nic', 'youtube', 'web'])
    .describe("web = a link found on the court's official page (Module 17-4b)"),
  sortOrder: z.number(),
});
export const liveStreamItem = baseItem.extend({
  platform: z.enum(['website', 'youtube']).describe('youtube → open in the YouTube app'),
  note: z.string().nullable(),
  label: z.string().describe('"Official live stream from <court name>"'),
});
export const adminLiveStreamItem = baseItem.extend({
  isActive: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const notFound = () => AppError.notFound('Live stream link not found.');
const courtMissing = () => AppError.notFound('Court not found.');

// --- App ----------------------------------------------------------------------------------------
/** Mounted at /v1/courts (next to the court directory). */
export const courtLiveRouter = Router();
courtLiveRouter.get(
  '/:id/live-streams',
  authenticate(),
  allow(['advocate'], { verified: true }),
  validate({ params: courtParams }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    const court = await db
      .selectFrom('courts')
      .select(['id', 'name'])
      .where('id', '=', req.params.id)
      .executeTakeFirst();
    if (!court) throw courtMissing();
    const rows = await db
      .selectFrom('court_live_streams as s')
      .select(COLS)
      .where('s.court_id', '=', req.params.id)
      .where('s.is_active', '=', true)
      .where('s.status', '=', 'active')
      .where('s.deleted_at', 'is', null)
      .orderBy('s.sort_order')
      .orderBy('s.created_at')
      .limit(50)
      .execute();
    sendList(
      res,
      rows.map((r) => {
        const youtube = r.kind === 'youtube';
        return {
          ...appItem(r as Row),
          platform: youtube ? ('youtube' as const) : ('website' as const),
          note: youtube
            ? null
            : "Opens the court's own page. Some courts ask for your mobile number (OTP) there: that is the court's login, not Advo360's.",
          label: `Official live stream from ${court.name}`,
        };
      }),
      null,
    );
  }),
);

// --- Admin --------------------------------------------------------------------------------------
export const adminLiveStreamsRouter = Router();
const editors = [authenticateAdmin(), allowAdmin(['moderator', 'super'])];

adminLiveStreamsRouter.get(
  '/court-live-streams',
  ...editors,
  validate({ query: adminStreamsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as unknown as z.infer<typeof adminStreamsQuery>;
    let query = db
      .selectFrom('court_live_streams as s')
      .select(COLS)
      .where('s.deleted_at', 'is', null)
      .orderBy('s.created_at', 'desc')
      .orderBy('s.id', 'desc')
      .limit(q.limit + 1);
    if (q.courtId) query = query.where('s.court_id', '=', q.courtId);
    if (q.cursor) {
      const [at, id] = decodeCursor(q.cursor, [
        (v) => typeof v === 'string',
        (v) => typeof v === 'string',
      ]);
      query = query.where((eb) =>
        eb.or([
          eb('s.created_at', '<', new Date(at!)),
          eb.and([eb('s.created_at', '=', new Date(at!)), eb('s.id', '<', id!)]),
        ]),
      );
    }
    const rows = (await query.execute()) as Row[];
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    sendList(
      res,
      page.map(adminItem),
      rows.length > q.limit && last
        ? encodeCursor([new Date(last.created_at).toISOString(), last.id])
        : null,
    );
  }),
);

adminLiveStreamsRouter.post(
  '/court-live-streams',
  ...editors,
  validate({ body: createStreamBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(async (req: Request, res: Response) => {
    const admin = requireAdmin(req);
    const b = req.body as z.infer<typeof createStreamBody>;
    const kind = streamKind(b.url, b.officialYoutube === true);
    const court = await db
      .selectFrom('courts')
      .select('id')
      .where('id', '=', b.courtId)
      .executeTakeFirst();
    if (!court) {
      throw AppError.validation([
        { location: 'body', path: 'courtId', message: 'Court not found.', code: 'custom' },
      ]);
    }
    const row = await db.transaction().execute(async (trx) => {
      const r = await trx
        .insertInto('court_live_streams')
        .values({
          court_id: b.courtId,
          title: b.title,
          url: b.url,
          kind,
          sort_order: b.sortOrder ?? 0,
          is_active: b.isActive ?? true,
          created_by: admin.adminId,
          updated_by: admin.adminId,
        })
        .returning(RET)
        .executeTakeFirstOrThrow();
      await insertAudit(trx, {
        actorType: 'admin',
        actorId: admin.adminId,
        action: 'court_live_stream.create',
        targetType: 'court_live_stream',
        targetId: r.id,
        ip: req.ip ?? null,
        meta: { courtId: b.courtId, url: b.url, kind },
      });
      return r as Row;
    });
    sendResource(res, adminItem(row), 201);
  }),
);

adminLiveStreamsRouter.patch(
  '/court-live-streams/:id',
  ...editors,
  validate({ params: streamParams, body: updateStreamBody }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    const admin = requireAdmin(req);
    const b = req.body as z.infer<typeof updateStreamBody>;
    const row = await db.transaction().execute(async (trx) => {
      const cur = await trx
        .selectFrom('court_live_streams as s')
        .select(COLS)
        .where('s.id', '=', req.params.id)
        .where('s.deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (!cur) throw notFound();
      // A changed link is checked again; an unchanged YouTube link stays confirmed.
      const kind =
        b.url !== undefined
          ? streamKind(b.url, b.officialYoutube === true)
          : (cur.kind as StreamKind);
      const r = await trx
        .updateTable('court_live_streams as s')
        .set({
          ...(b.title !== undefined && { title: b.title }),
          ...(b.url !== undefined && { url: b.url, kind }),
          ...(b.sortOrder !== undefined && { sort_order: b.sortOrder }),
          ...(b.isActive !== undefined && { is_active: b.isActive }),
          updated_by: admin.adminId,
          updated_at: new Date(),
        })
        .where('s.id', '=', req.params.id)
        .returning(COLS)
        .executeTakeFirstOrThrow();
      await insertAudit(trx, {
        actorType: 'admin',
        actorId: admin.adminId,
        action: 'court_live_stream.update',
        targetType: 'court_live_stream',
        targetId: r.id,
        ip: req.ip ?? null,
        meta: b,
      });
      return r as Row;
    });
    sendResource(res, adminItem(row));
  }),
);

adminLiveStreamsRouter.delete(
  '/court-live-streams/:id',
  ...editors,
  validate({ params: streamParams }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    const admin = requireAdmin(req);
    await db.transaction().execute(async (trx) => {
      const r = await trx
        .updateTable('court_live_streams')
        .set({ deleted_at: new Date(), updated_by: admin.adminId, updated_at: new Date() })
        .where('id', '=', req.params.id)
        .where('deleted_at', 'is', null)
        .returning('id')
        .executeTakeFirst();
      if (!r) throw notFound();
      await insertAudit(trx, {
        actorType: 'admin',
        actorId: admin.adminId,
        action: 'court_live_stream.delete',
        targetType: 'court_live_stream',
        targetId: r.id,
        ip: req.ip ?? null,
        meta: {},
      });
    });
    sendNoContent(res);
  }),
);
