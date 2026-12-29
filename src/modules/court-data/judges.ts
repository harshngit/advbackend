import { Router, type Request, type Response } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { exactObject } from '../../lib/exactObject.js';
import { likeEscape } from '../../lib/search.js';
import { asyncHandler, sendList, sendResource } from '../../lib/http.js';
import { allowAdmin, authenticateAdmin, requireAdmin } from '../../middleware/adminAuth.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { insertAudit } from '../audit/audit.repo.js';
import { findOwnLiveCase } from '../cases/case-access.js';
import { caseNotFound } from '../cases/cases.errors.js';
import {
  refreshComplex,
  refreshCourtIfStale,
  startDirectoryRun,
  JUDGE_NOT_LISTED,
  splitJudges,
} from './directory.js';
import { CourtProviderError, providerEnabled, providerFailed } from './provider/gate.js';
import { COURT_SOURCE_LABEL } from './snapshot.js';
import { liveFieldsOf, liveLinksFor } from './live-links.js';
import { liveFields } from '../courts/courts.schemas.js';
import { getSnapshot } from './snapshots.js';

/**
 * Module 17-6: judges on cases and courtrooms (public information; no ratings or statistics).
 *   GET /v1/courts/:id/judges?judge=      benches (complexes) → courtrooms by court no.
 *   GET /v1/cases/:id/court-judges        the case's judges, per-hearing judges, its courtroom
 * Admin (17-6b): mapping list, PUT link, POST refresh one complex, GET sync status, POST sync.
 */
const guard = [authenticate(), allow(['advocate'], { verified: true })];
const label = (judges: string[]) => (judges.length > 0 ? judges.join(', ') : JUDGE_NOT_LISTED);
const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
const roomOrder = sql`nullif(regexp_replace(coalesce(r.court_no, ''), '[^0-9]', '', 'g'), '')::int`;

export const courtParams = z.object({ id: z.string().uuid() }).strict();
export const judgesQuery = z
  .object({ judge: z.string().trim().min(2).max(100).optional() })
  .strict();

function roomItem(r: {
  id: string;
  court_no: string | null;
  court_name: string | null;
  court_division: string | null;
  judge_names: string[] | null;
}) {
  const judges = r.judge_names ?? [];
  return {
    id: r.id,
    courtNo: r.court_no,
    courtName: r.court_name,
    division: r.court_division,
    judges,
    judgeLabel: label(judges),
  };
}

/** True per court id: the court has at least one courtroom with a listed judge. */
export async function judgeDataFlags(courtIds: string[]): Promise<Set<string>> {
  if (courtIds.length === 0) return new Set();
  const rows = await db
    .selectFrom('court_complexes_ext as x')
    .innerJoin('courtrooms as r', 'r.complex_ext_id', 'x.id')
    .select('x.court_id')
    .distinct()
    .where('x.court_id', 'in', courtIds)
    .where('r.is_active', '=', true)
    .where(sql<boolean>`cardinality(r.judge_names) > 0`)
    .execute();
  return new Set(rows.map((r) => r.court_id!));
}

export async function courtJudges(courtId: string, judge?: string) {
  const court = await db
    .selectFrom('courts')
    .select(['id', 'name'])
    .where('id', '=', courtId)
    .where('is_active', '=', true)
    .executeTakeFirst();
  if (!court) throw AppError.notFound('Court not found.');
  await refreshCourtIfStale(courtId);
  const complexes = await db
    .selectFrom('court_complexes_ext')
    .select(['id', 'complex_name', 'district_name', 'last_synced_at'])
    .where('court_id', '=', courtId)
    .orderBy('complex_name')
    .execute();
  let q = db
    .selectFrom('courtrooms as r')
    .select([
      'r.id',
      'r.complex_ext_id',
      'r.court_no',
      'r.court_name',
      'r.court_division',
      'r.judge_names',
    ])
    .where(
      'r.complex_ext_id',
      'in',
      complexes.length ? complexes.map((c) => c.id) : ['00000000-0000-0000-0000-000000000000'],
    )
    .where('r.is_active', '=', true);
  if (judge) {
    const like = `%${likeEscape(judge.toLowerCase())}%`;
    q = q.where(
      sql<boolean>`exists (select 1 from unnest(r.judge_names) j where lower(j) like ${like})`,
    );
  }
  const rooms = await q
    .orderBy(roomOrder, (ob) => ob.asc().nullsLast())
    .orderBy('r.court_no')
    .execute();
  const benches = complexes
    .map((c) => ({
      id: c.id,
      name: c.complex_name,
      district: c.district_name,
      lastSyncedAt: iso(c.last_synced_at),
      courtrooms: rooms.filter((r) => r.complex_ext_id === c.id).map(roomItem),
    }))
    .filter((b) => !judge || b.courtrooms.length > 0);
  const synced = complexes.map((c) => c.last_synced_at).filter(Boolean) as Date[];
  const live = await liveLinksFor([court.id]);
  return {
    courtId: court.id,
    courtName: court.name,
    ...liveFieldsOf(live, court.id),
    hasJudgeData: rooms.some((r) => (r.judge_names ?? []).length > 0),
    lastSyncedAt: synced.length
      ? iso(new Date(Math.max(...synced.map((d) => new Date(d).getTime()))))
      : null,
    source: COURT_SOURCE_LABEL,
    benches,
  };
}

/** The case's judges (court record) + the courtroom's current judge (court directory). */
export async function caseJudges(userId: string, caseId: string) {
  const c = await findOwnLiveCase(db, userId, caseId);
  if (!c) throw caseNotFound();
  const w = await db
    .selectFrom('cnr_watches')
    .select('cnr')
    .where('case_id', '=', caseId)
    .where('advocate_id', '=', userId)
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (!w) throw AppError.notFound('This case is not linked to court data.');
  const snap = await getSnapshot(db, w.cnr.trim());
  if (!snap) throw AppError.notFound('This case is not linked to court data.');
  const d = snap.data;
  let courtroom: (ReturnType<typeof roomItem> & { lastSyncedAt: string | null }) | null = null;
  if (c.court_id && d.courtNo) {
    const r = await db
      .selectFrom('courtrooms as r')
      .innerJoin('court_complexes_ext as x', 'x.id', 'r.complex_ext_id')
      .select([
        'r.id',
        'r.court_no',
        'r.court_name',
        'r.court_division',
        'r.judge_names',
        'x.last_synced_at',
      ])
      .where('x.court_id', '=', c.court_id)
      .where('r.is_active', '=', true)
      .where('r.court_no', '=', d.courtNo)
      .limit(1)
      .executeTakeFirst();
    if (r) courtroom = { ...roomItem(r), lastSyncedAt: iso(r.last_synced_at) };
  }
  const seen = new Set<string>();
  // eCourts sends "-" / "NA" for no judge: those are dropped (shown as "Judge not listed").
  const caseJudgeNames = [...new Set(d.judges.flatMap((j) => splitJudges(j)))];
  const hearingJudges = d.hearings
    .filter((h) => h.judge && splitJudges(h.judge).length > 0)
    .map((h) => ({ date: h.date, judge: h.judge!.trim() }))
    .filter((h) => {
      const k = `${h.date}|${h.judge}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
  return {
    cnr: snap.cnr,
    caseJudges: caseJudgeNames,
    caseJudgeLabel: label(caseJudgeNames),
    hearingJudges,
    courtroom,
    lastSyncedAt: snap.fetchedAt.toISOString(),
    source: COURT_SOURCE_LABEL,
  };
}

// --- App routes ---------------------------------------------------------------------------------
/** Mounted at /v1/courts. */
export const courtJudgesRouter = Router();
courtJudgesRouter.get(
  '/:id/judges',
  ...guard,
  validate({ params: courtParams, query: judgesQuery }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    const q = req.query as { judge?: string };
    sendResource(res, await courtJudges(req.params.id, q.judge));
  }),
);
/** Mounted at /v1/cases. */
export const caseJudgesRouter = Router();
caseJudgesRouter.get(
  '/:id/court-judges',
  ...guard,
  validate({ params: courtParams }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    sendResource(res, await caseJudges(requireAuth(req).userId, req.params.id));
  }),
);

// --- Admin (17-6b) --------------------------------------------------------------------------------
export const adminDirectoryRouter = Router();
const editors = [authenticateAdmin(), allowAdmin(['moderator', 'super'])];
const superOnly = [authenticateAdmin(), allowAdmin(['super'])];

export const complexesQuery = z
  .object({
    mapped: z.enum(['true', 'false']).optional(),
    state: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9]{1,10}$/)
      .optional(),
    q: z.string().trim().min(2).max(100).optional(),
    cursor: z.string().max(300).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
export const complexParams = z.object({ id: z.string().uuid() }).strict();
export const mappingBody = exactObject({ courtId: z.string().uuid().nullable() });

export const complexItem = z.object({
  id: z.string().uuid(),
  stateCode: z.string(),
  stateName: z.string().nullable(),
  districtCode: z.string(),
  districtName: z.string().nullable(),
  complexCode: z.string(),
  complexName: z.string().nullable(),
  court: z.object({ id: z.string().uuid(), name: z.string() }).nullable(),
  mappingSource: z.enum(['auto', 'admin']).nullable(),
  courtrooms: z.number(),
  courtroomsWithJudge: z.number(),
  lastSyncedAt: z.string().nullable(),
  syncError: z.string().nullable(),
});

const complexSelect = () =>
  db
    .selectFrom('court_complexes_ext as x')
    .leftJoin('courts as c', 'c.id', 'x.court_id')
    .select([
      'x.id',
      'x.state_code',
      'x.state_name',
      'x.district_code',
      'x.district_name',
      'x.complex_code',
      'x.complex_name',
      'x.court_id',
      'c.name as court_name',
      'x.mapping_source',
      'x.last_synced_at',
      'x.sync_error',
      sql<string>`(select count(*) from courtrooms r where r.complex_ext_id = x.id and r.is_active)`.as(
        'rooms',
      ),
      sql<string>`(select count(*) from courtrooms r where r.complex_ext_id = x.id and r.is_active and cardinality(r.judge_names) > 0)`.as(
        'judged',
      ),
    ]);
type ComplexRow = Awaited<ReturnType<ReturnType<typeof complexSelect>['execute']>>[number];
const toComplex = (r: ComplexRow) => ({
  id: r.id,
  stateCode: r.state_code,
  stateName: r.state_name,
  districtCode: r.district_code,
  districtName: r.district_name,
  complexCode: r.complex_code,
  complexName: r.complex_name,
  court: r.court_id && r.court_name ? { id: r.court_id, name: r.court_name } : null,
  mappingSource: r.mapping_source as 'auto' | 'admin' | null,
  courtrooms: Number(r.rooms),
  courtroomsWithJudge: Number(r.judged),
  lastSyncedAt: iso(r.last_synced_at),
  syncError: r.sync_error,
});
async function complexById(id: string) {
  const r = await complexSelect().where('x.id', '=', id).executeTakeFirst();
  if (!r) throw AppError.notFound('Court complex not found.');
  return toComplex(r);
}

adminDirectoryRouter.get(
  '/court-directory/complexes',
  ...editors,
  validate({ query: complexesQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const f = req.query as unknown as z.infer<typeof complexesQuery>;
    let q = complexSelect()
      .orderBy('x.state_code')
      .orderBy('x.district_code')
      .orderBy('x.complex_code')
      .limit(f.limit + 1);
    if (f.mapped === 'true') q = q.where('x.court_id', 'is not', null);
    if (f.mapped === 'false') q = q.where('x.court_id', 'is', null);
    if (f.state) q = q.where('x.state_code', '=', f.state.toUpperCase());
    if (f.q) {
      const like = `%${likeEscape(f.q.toLowerCase())}%`;
      q = q.where((eb) =>
        eb.or([
          eb(sql`lower(x.complex_name)`, 'like', like),
          eb(sql`lower(x.district_name)`, 'like', like),
          eb('x.complex_code', '=', f.q!),
        ]),
      );
    }
    if (f.cursor) {
      const [s, d, c] = decodeCursor(f.cursor, [
        (v) => typeof v === 'string',
        (v) => typeof v === 'string',
        (v) => typeof v === 'string',
      ]);
      q = q.where(
        sql<boolean>`(x.state_code, x.district_code, x.complex_code) > (${s}, ${d}, ${c})`,
      );
    }
    const rows = await q.execute();
    const page = rows.slice(0, f.limit);
    const last = page[page.length - 1];
    sendList(
      res,
      page.map(toComplex),
      rows.length > f.limit && last
        ? encodeCursor([last.state_code, last.district_code, last.complex_code])
        : null,
    );
  }),
);

adminDirectoryRouter.put(
  '/court-directory/complexes/:id/court',
  ...editors,
  validate({ params: complexParams, body: mappingBody }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    const admin = requireAdmin(req);
    const { courtId } = req.body as z.infer<typeof mappingBody>;
    if (courtId) {
      const c = await db
        .selectFrom('courts')
        .select('id')
        .where('id', '=', courtId)
        .executeTakeFirst();
      if (!c) {
        throw AppError.validation([
          { location: 'body', path: 'courtId', message: 'Court not found.', code: 'custom' },
        ]);
      }
    }
    await db.transaction().execute(async (trx) => {
      const r = await trx
        .updateTable('court_complexes_ext')
        .set({
          court_id: courtId,
          mapping_source: 'admin',
          mapped_by: admin.adminId,
          updated_at: new Date(),
        })
        .where('id', '=', req.params.id)
        .returning('id')
        .executeTakeFirst();
      if (!r) throw AppError.notFound('Court complex not found.');
      await insertAudit(trx, {
        actorType: 'admin',
        actorId: admin.adminId,
        action: 'court_directory.map',
        targetType: 'court_complex',
        targetId: r.id,
        ip: req.ip ?? null,
        meta: { courtId },
      });
    });
    sendResource(res, await complexById(req.params.id));
  }),
);

adminDirectoryRouter.post(
  '/court-directory/complexes/:id/refresh',
  ...editors,
  validate({ params: complexParams }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    await complexById(req.params.id);
    if (!providerEnabled()) {
      throw new AppError(422, 'COURT_DATA_NOT_ENABLED', 'Court data is not available right now.');
    }
    try {
      await refreshComplex(req.params.id, 'admin', 10_000);
    } catch (err) {
      if (err instanceof CourtProviderError) throw providerFailed();
      throw err;
    }
    sendResource(res, await complexById(req.params.id));
  }),
);

adminDirectoryRouter.post(
  '/court-directory/sync',
  ...superOnly,
  asyncHandler(async (req: Request, res: Response) => {
    const admin = requireAdmin(req);
    if (!providerEnabled()) {
      throw new AppError(422, 'COURT_DATA_NOT_ENABLED', 'Court data is not available right now.');
    }
    const id = await startDirectoryRun('admin');
    if (!id)
      throw AppError.conflict('COURT_DIRECTORY_RUNNING', 'A directory sync is already running.');
    await insertAudit(db, {
      actorType: 'admin',
      actorId: admin.adminId,
      action: 'court_directory.sync_start',
      targetType: 'court_directory_run',
      targetId: id,
      ip: req.ip ?? null,
      meta: {},
    });
    sendResource(res, await directoryStatus(), 202);
  }),
);

export const courtroomsQuery = z
  .object({ includeInactive: z.enum(['true', 'false']).default('false') })
  .strict();

/** Admin: one complex's courtrooms with judge names (current + recent history). Read-only. */
export async function complexCourtrooms(id: string, includeInactive: boolean) {
  const complex = await complexById(id);
  let q = db
    .selectFrom('courtrooms as r')
    .select([
      'r.id',
      'r.court_no',
      'r.court_name',
      'r.court_division',
      'r.judge_names',
      'r.is_active',
      'r.last_seen_at',
      'r.updated_at',
    ])
    .where('r.complex_ext_id', '=', id);
  if (!includeInactive) q = q.where('r.is_active', '=', true);
  const rooms = await q
    .orderBy(roomOrder, (ob) => ob.asc().nullsLast())
    .orderBy('r.court_no')
    .execute();
  const history = rooms.length
    ? await db
        .selectFrom('courtroom_judge_history')
        .select(['courtroom_id', 'judge_names', 'seen_from', 'seen_to'])
        .where(
          'courtroom_id',
          'in',
          rooms.map((r) => r.id),
        )
        .orderBy('seen_from', 'desc')
        .execute()
    : [];
  return {
    complex,
    source: COURT_SOURCE_LABEL,
    courtrooms: rooms.map((r) => ({
      ...roomItem(r),
      isActive: r.is_active,
      lastSeenAt: iso(r.last_seen_at),
      updatedAt: iso(r.updated_at),
      history: history
        .filter((h) => h.courtroom_id === r.id)
        .slice(0, 10)
        .map((h) => ({
          judges: h.judge_names,
          judgeLabel: label(h.judge_names),
          from: iso(h.seen_from),
          to: iso(h.seen_to),
        })),
    })),
  };
}

adminDirectoryRouter.get(
  '/court-directory/complexes/:id/courtrooms',
  ...editors,
  validate({ params: complexParams, query: courtroomsQuery }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    const f = req.query as unknown as z.infer<typeof courtroomsQuery>;
    sendResource(res, await complexCourtrooms(req.params.id, f.includeInactive === 'true'));
  }),
);

export async function directoryStatus() {
  const run = await db
    .selectFrom('court_directory_runs')
    .selectAll()
    .orderBy('started_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  const queue = run
    ? await db
        .selectFrom('court_directory_queue')
        .select([
          sql<string>`count(*)`.as('total'),
          sql<string>`count(*) filter (where done_at is null)`.as('pending'),
          sql<string>`count(*) filter (where error is not null and done_at is not null)`.as(
            'failed',
          ),
        ])
        .where('run_id', '=', run.id)
        .executeTakeFirstOrThrow()
    : null;
  const cx = await db
    .selectFrom('court_complexes_ext')
    .select([
      sql<string>`count(*)`.as('total'),
      sql<string>`count(*) filter (where court_id is not null)`.as('mapped'),
      sql<string>`count(*) filter (where mapping_source = 'admin')`.as('admin'),
      sql<string>`count(*) filter (where last_synced_at > now() - interval '24 hours')`.as('fresh'),
      sql<string>`count(*) filter (where sync_error is not null)`.as('errors'),
    ])
    .executeTakeFirstOrThrow();
  const rooms = await db
    .selectFrom('courtrooms')
    .select([
      sql<string>`count(*) filter (where is_active)`.as('total'),
      sql<string>`count(*) filter (where is_active and cardinality(judge_names) > 0)`.as('judged'),
    ])
    .executeTakeFirstOrThrow();
  return {
    providerEnabled: providerEnabled(),
    run: run
      ? {
          id: run.id,
          trigger: run.trigger as 'job' | 'admin',
          status: run.status as 'running' | 'done' | 'failed',
          requests: run.requests,
          errors: run.errors,
          startedAt: iso(run.started_at)!,
          finishedAt: iso(run.finished_at),
          steps: Number(queue!.total),
          pending: Number(queue!.pending),
          failed: Number(queue!.failed),
        }
      : null,
    complexes: {
      total: Number(cx.total),
      mapped: Number(cx.mapped),
      unmapped: Number(cx.total) - Number(cx.mapped),
      adminMapped: Number(cx.admin),
      syncedLast24h: Number(cx.fresh),
      withErrors: Number(cx.errors),
    },
    courtrooms: {
      total: Number(rooms.total),
      withJudge: Number(rooms.judged),
      judgeNotListed: Number(rooms.total) - Number(rooms.judged),
    },
  };
}

adminDirectoryRouter.get(
  '/court-directory/status',
  ...editors,
  asyncHandler(async (_req: Request, res: Response) => {
    sendResource(res, await directoryStatus());
  }),
);

// --- Response schemas (OpenAPI) ------------------------------------------------------------------
const nul = z.string().nullable();
export const courtroomItem = z.object({
  id: z.string().uuid(),
  courtNo: nul.describe('Court room number'),
  courtName: nul,
  division: nul,
  judges: z.array(z.string()),
  judgeLabel: z.string().describe('Judges joined, or "Judge not listed" when vacant / unknown'),
});
export const courtJudgesResponse = z.object({
  courtId: z.string().uuid(),
  courtName: z.string(),
  ...liveFields,
  hasJudgeData: z.boolean(),
  lastSyncedAt: nul,
  source: z.literal('eCourts (via eCourtsIndia)'),
  benches: z.array(
    z.object({
      id: z.string().uuid(),
      name: nul,
      district: nul,
      lastSyncedAt: nul,
      courtrooms: z.array(courtroomItem),
    }),
  ),
});
export const caseJudgesResponse = z.object({
  cnr: z.string(),
  caseJudges: z.array(z.string()),
  caseJudgeLabel: z.string(),
  hearingJudges: z.array(z.object({ date: nul, judge: z.string() })),
  courtroom: courtroomItem.extend({ lastSyncedAt: nul }).nullable(),
  lastSyncedAt: z.string(),
  source: z.literal('eCourts (via eCourtsIndia)'),
});
const count = z.number();
export const directoryStatusResponse = z.object({
  providerEnabled: z.boolean(),
  run: z
    .object({
      id: z.string().uuid(),
      trigger: z.enum(['job', 'admin']),
      status: z.enum(['running', 'done', 'failed']),
      requests: count,
      errors: count,
      startedAt: z.string(),
      finishedAt: nul,
      steps: count,
      pending: count,
      failed: count,
    })
    .nullable(),
  complexes: z.object({
    total: count,
    mapped: count,
    unmapped: count,
    adminMapped: count,
    syncedLast24h: count,
    withErrors: count,
  }),
  courtrooms: z.object({ total: count, withJudge: count, judgeNotListed: count }),
});

export const adminCourtroomsResponse = z.object({
  complex: complexItem,
  source: z.string(),
  courtrooms: z.array(
    courtroomItem.extend({
      isActive: z.boolean(),
      lastSeenAt: z.string().nullable(),
      updatedAt: z.string().nullable(),
      history: z.array(
        z.object({
          judges: z.array(z.string()),
          judgeLabel: z.string(),
          from: z.string().nullable(),
          to: z.string().nullable().describe('null = sitting now'),
        }),
      ),
    }),
  ),
});
