import { Router, type Request, type Response } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { exactObject } from '../../lib/exactObject.js';
import { asyncHandler, sendList, sendResource } from '../../lib/http.js';
import { todayIst } from '../../lib/istDate.js';
import { allowAdmin, authenticateAdmin, requireAdmin } from '../../middleware/adminAuth.js';
import { validate } from '../../middleware/validate.js';
import { insertAudit } from '../audit/audit.repo.js';
import {
  COURT_DATA_PRICES,
  type EndpointPrice,
  ORDER_PDF_SOURCES,
} from '../../config/court-data-prices.js';
import { budgetToday } from './provider/budget.js';
import { settingsView, updateSettings } from './settings.js';

/**
 * Module 17 admin routes (inside /v1/admin, behind the admin IP allow-list):
 *   GET  /court-data/usage                 super — spend today / month, budget, cache hit %
 *   GET  /court-data/settings              super
 *   PUT  /court-data/settings              super — DB overrides of the .env defaults (audited)
 *   GET  /court-establishments             super, moderator — CNR prefix → court mappings
 *   PUT  /court-establishments/:code       super, moderator — set the court (audited, wins)
 */
export const adminCourtDataRouter = Router();
const superOnly = [authenticateAdmin(), allowAdmin(['super'])];
const editors = [authenticateAdmin(), allowAdmin(['moderator', 'super'])];

const PAID = Object.entries(COURT_DATA_PRICES)
  .filter(([, p]) => (p as EndpointPrice).payg > 0)
  .map(([k]) => k);

async function spendSince(fromDay: string) {
  const byEndpoint = await db
    .selectFrom('court_api_calls')
    .select((eb) => [
      'endpoint',
      eb.fn.countAll<string>().as('calls'),
      sql<string>`count(*) filter (where served_from = 'provider')`.as('provider_calls'),
      sql<string>`count(*) filter (where served_from = 'cache')`.as('cache_hits'),
      sql<string>`count(*) filter (where charged)`.as('charged_calls'),
      sql<string>`coalesce(sum(price_paise), 0)`.as('paise'),
    ])
    .where('day', '>=', fromDay)
    .groupBy('endpoint')
    .orderBy('endpoint')
    .execute();
  const byTrigger = await db
    .selectFrom('court_api_calls')
    .select((eb) => [
      'trigger',
      eb.fn.countAll<string>().as('calls'),
      sql<string>`coalesce(sum(price_paise), 0)`.as('paise'),
    ])
    .where('day', '>=', fromDay)
    .where('served_from', '=', 'provider')
    .groupBy('trigger')
    .execute();
  const paid = byEndpoint.filter((r) => PAID.includes(r.endpoint));
  const hits = paid.reduce((a, r) => a + Number(r.cache_hits), 0);
  const total = paid.reduce((a, r) => a + Number(r.calls), 0);
  return {
    spentPaise: byEndpoint.reduce((a, r) => a + Number(r.paise), 0),
    cacheHitPct: total === 0 ? null : Math.round((hits * 1000) / total) / 10,
    byEndpoint: byEndpoint.map((r) => ({
      endpoint: r.endpoint,
      calls: Number(r.calls),
      providerCalls: Number(r.provider_calls),
      cacheHits: Number(r.cache_hits),
      chargedCalls: Number(r.charged_calls),
      paise: Number(r.paise),
    })),
    byTrigger: Object.fromEntries(
      byTrigger.map((r) => [r.trigger, { calls: Number(r.calls), paise: Number(r.paise) }]),
    ),
  };
}

adminCourtDataRouter.get(
  '/court-data/usage',
  ...superOnly,
  asyncHandler(async (_req: Request, res: Response) => {
    const today = todayIst();
    const monthStart = `${today.slice(0, 8)}01`;
    const topUsers = await db
      .selectFrom('court_api_calls as c')
      .leftJoin('users as u', 'u.id', 'c.user_id')
      .select((eb) => [
        'c.user_id',
        'u.full_name',
        eb.fn.countAll<string>().as('paid_taps'),
        sql<string>`coalesce(sum(c.price_paise), 0)`.as('paise'),
      ])
      .where('c.day', '>=', monthStart)
      .where('c.trigger', '=', 'user')
      .where('c.charged', '=', true)
      .where('c.user_id', 'is not', null)
      .groupBy(['c.user_id', 'u.full_name'])
      .orderBy('paise', 'desc')
      .limit(10)
      .execute();
    const links = await db
      .selectFrom('cnr_watches')
      .select([
        sql<string>`count(*) filter (where status = 'active')`.as('active'),
        sql<string>`count(distinct cnr) filter (where status = 'active')`.as('cnrs'),
      ])
      .executeTakeFirst();
    const snaps = await db
      .selectFrom('court_case_snapshots')
      .select([
        sql<string>`count(*)`.as('total'),
        sql<string>`count(*) filter (where refresh_status = 'pending')`.as('pending'),
      ])
      .executeTakeFirst();
    sendResource(res, {
      budget: await budgetToday(),
      today: await spendSince(today),
      month: { from: monthStart, ...(await spendSince(monthStart)) },
      topUsers: topUsers.map((u) => ({
        userId: u.user_id,
        name: u.full_name,
        paidTaps: Number(u.paid_taps),
        paise: Number(u.paise),
      })),
      links: {
        activeLinks: Number(links?.active ?? 0),
        linkedCnrs: Number(links?.cnrs ?? 0),
        snapshots: Number(snaps?.total ?? 0),
        pendingRefreshes: Number(snaps?.pending ?? 0),
      },
    });
  }),
);

adminCourtDataRouter.get(
  '/court-data/settings',
  ...superOnly,
  asyncHandler(async (_req: Request, res: Response) => {
    sendResource(res, await settingsView());
  }),
);

const hours = (max: number) => z.number().int().min(1).max(max).nullable().optional();
export const settingsBody = exactObject(
  {
    dailyBudgetPaise: z.number().int().min(0).max(100_000_000).nullable().optional(),
    jobSharePct: z.number().int().min(0).max(100).nullable().optional(),
    refreshCooldownHours: hours(168),
    snapshotFreshHours: hours(720),
    syncHearingSoonDays: hours(30),
    syncWeekDays: hours(30),
    syncDefaultDays: hours(60),
    syncDisposedDays: hours(120),
    disposedSyncMonths: z.number().int().min(0).max(24).nullable().optional(),
    orderPdfSource: z.enum(ORDER_PDF_SOURCES).nullable().optional(),
  },
  { atLeastOne: true },
);

adminCourtDataRouter.put(
  '/court-data/settings',
  ...superOnly,
  validate({ body: settingsBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const admin = requireAdmin(req);
    const patch = req.body as z.infer<typeof settingsBody>;
    await db.transaction().execute(async (trx) => {
      await updateSettings(trx, patch, admin.adminId);
      await insertAudit(trx, {
        actorType: 'admin',
        actorId: admin.adminId,
        action: 'court_data.settings_update',
        targetType: 'court_data_settings',
        targetId: null,
        ip: req.ip ?? null,
        meta: patch,
      });
    });
    sendResource(res, await settingsView());
  }),
);

export const establishmentsQuery = z
  .object({
    source: z.enum(['auto', 'advocate', 'admin']).optional(),
    cursor: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

export const establishmentItem = z.object({
  code: z.string(),
  source: z.enum(['auto', 'advocate', 'admin']),
  providerCourtName: z.string().nullable(),
  state: z.string().nullable(),
  district: z.string().nullable(),
  court: z.object({
    id: z.string().uuid(),
    name: z.string(),
    district: z.string().nullable(),
    state: z.string(),
  }),
  updatedAt: z.string(),
});

adminCourtDataRouter.get(
  '/court-establishments',
  ...editors,
  validate({ query: establishmentsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as unknown as z.infer<typeof establishmentsQuery>;
    let query = db
      .selectFrom('court_establishments as e')
      .innerJoin('courts as c', 'c.id', 'e.court_id')
      .select([
        'e.code',
        'e.source',
        'e.court_name',
        'e.state',
        'e.district',
        'e.updated_at',
        'c.id as court_id',
        'c.name as court',
        'c.district as court_district',
        'c.state as court_state',
      ])
      .orderBy('e.updated_at', 'desc')
      .orderBy('e.code', 'desc')
      .limit(q.limit + 1);
    if (q.source) query = query.where('e.source', '=', q.source);
    if (q.cursor) {
      const [at, code] = decodeCursor(q.cursor, [
        (v) => typeof v === 'string',
        (v) => typeof v === 'string',
      ]);
      query = query.where((eb) =>
        eb.or([
          eb('e.updated_at', '<', new Date(at!)),
          eb.and([eb('e.updated_at', '=', new Date(at!)), eb('e.code', '<', code!)]),
        ]),
      );
    }
    const rows = await query.execute();
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    sendList(
      res,
      page.map((r) => ({
        code: r.code,
        source: r.source,
        providerCourtName: r.court_name,
        state: r.state,
        district: r.district,
        court: { id: r.court_id, name: r.court, district: r.court_district, state: r.court_state },
        updatedAt: new Date(r.updated_at).toISOString(),
      })),
      rows.length > q.limit && last
        ? encodeCursor([new Date(last.updated_at).toISOString(), last.code])
        : null,
    );
  }),
);

export const establishmentParams = z
  .object({
    code: z.string().regex(/^[A-Z]{4}[0-9]{2}$/, 'A 6-character CNR prefix, e.g. DLND02.'),
  })
  .strict();
export const establishmentBody = exactObject({ courtId: z.string().uuid() });

adminCourtDataRouter.put(
  '/court-establishments/:code',
  ...editors,
  validate({ params: establishmentParams, body: establishmentBody }),
  asyncHandler(async (req: Request<{ code: string }>, res: Response) => {
    const admin = requireAdmin(req);
    const { courtId } = req.body as z.infer<typeof establishmentBody>;
    const court = await db
      .selectFrom('courts')
      .select(['id', 'name', 'district', 'state'])
      .where('id', '=', courtId)
      .executeTakeFirst();
    if (!court) throw AppError.notFound('Court not found.');
    const code = req.params.code;
    await db.transaction().execute(async (trx) => {
      const before = await trx
        .selectFrom('court_establishments')
        .select(['court_id', 'source'])
        .where('code', '=', code)
        .executeTakeFirst();
      await trx
        .insertInto('court_establishments')
        .values({ code, court_id: courtId, source: 'admin', admin_id: admin.adminId })
        .onConflict((oc) =>
          oc.column('code').doUpdateSet({
            court_id: courtId,
            source: 'admin',
            admin_id: admin.adminId,
            updated_at: new Date(),
          }),
        )
        .execute();
      await insertAudit(trx, {
        actorType: 'admin',
        actorId: admin.adminId,
        action: 'court_data.establishment_set',
        targetType: 'court_establishment',
        targetId: null,
        ip: req.ip ?? null,
        meta: { code, courtId, before: before ?? null },
      });
    });
    const row = await db
      .selectFrom('court_establishments')
      .selectAll()
      .where('code', '=', code)
      .executeTakeFirstOrThrow();
    sendResource(res, {
      code,
      source: 'admin',
      providerCourtName: row.court_name,
      state: row.state,
      district: row.district,
      court,
      updatedAt: new Date(row.updated_at).toISOString(),
    });
  }),
);
