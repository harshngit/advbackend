import { Router, type Request, type Response } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { db } from '../../db/kysely.js';
import type { Json } from '../../db/types.js';
import { exactObject } from '../../lib/exactObject.js';
import { AppError } from '../../lib/errors.js';
import { asyncHandler, sendResource } from '../../lib/http.js';
import { todayIst, istMidnight } from '../../lib/istDate.js';
import { logger } from '../../lib/logger.js';
import { rateLimit } from '../../lib/rateLimit.js';
import * as storage from '../../lib/storage.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { findOwnLiveCase } from '../cases/case-access.js';
import { caseNotFound } from '../cases/cases.errors.js';
import { notify } from '../notifications/notify.js';
import { courtFlags } from './flags.js';
import { isPdf, savePdf, storedPdf } from './orders.js';
import {
  CourtProviderError,
  courtProvider,
  providerEnabled,
  providerFailed,
} from './provider/gate.js';
import { paths } from './provider/endpoints.js';
import { getSnapshot } from './snapshots.js';

/**
 * Module 17-9: FIR PDF (COURT_FIR_PDF=on; off by default). Only for an advocate with an ACTIVE link
 * to a case whose court record has FIR details. Free lookup first; the PDF (₹5 PAYG, charged once
 * per FIR) is bought on a tap, stored once and served from our storage to every linked advocate.
 * When the police portal must be asked, the provider answers 202 + fetchRequestId: we poll the
 * free fetch status and download when READY, then push. At most 200 new fetches a day.
 */
export const FIR_LABEL = 'FIR true copy (via eCourtsIndia)';
export const FIR_DAILY_FETCHES = 200;
export const firTiming = { pollMs: 30_000, maxPollHours: 24 };
const LINK_TTL_SEC = 300;

const firOff = () =>
  new AppError(422, 'COURT_DATA_NOT_ENABLED', 'FIR copies are not available right now.');
const noFir = () =>
  new AppError(422, 'FIR_NOT_IN_CASE', 'The court record of this case has no FIR details.');
const firUnavailable = (msg = 'The police portal has no copy of this FIR.') =>
  new AppError(422, 'FIR_UNAVAILABLE', msg);
const dailyLimit = () =>
  new AppError(503, 'FIR_DAILY_LIMIT', 'Too many FIR requests today. Please try again tomorrow.', {
    retryAfterSec: Math.max(
      60,
      Math.ceil((istMidnight(todayIst()).getTime() + 86_400_000 - Date.now()) / 1000),
    ),
  });

const str = (v: unknown, max = 200): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
};

/** Optional corrections from the advocate (station names differ between court and police). */
export const firBody = exactObject({
  station: z.string().trim().min(2).max(120).optional(),
  stationCode: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{1,20}$/)
    .optional(),
  district: z.string().trim().min(2).max(120).optional(),
});
export const caseParams = z.object({ id: z.string().uuid() }).strict();

async function firContext(userId: string, caseId: string, body: z.infer<typeof firBody> = {}) {
  if (!(await findOwnLiveCase(db, userId, caseId))) throw caseNotFound();
  const w = await db
    .selectFrom('cnr_watches')
    .select('cnr')
    .where('case_id', '=', caseId)
    .where('advocate_id', '=', userId)
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (!w) throw AppError.notFound('This case is not linked to court data.');
  const snap = await getSnapshot(db, w.cnr.trim());
  const f = snap?.data.firDetails;
  const state = snap?.data.state;
  if (!snap || !f?.caseNumber || !state) throw noFir();
  const year = f.year && /^\d{4}$/.test(f.year) ? Number(f.year) : null;
  const station = body.station ?? f.policeStation ?? null;
  const stationCode = body.stationCode ?? null;
  if (!station && !stationCode) throw noFir();
  const district = body.district ?? snap.data.district ?? null;
  const key = [state, stationCode ?? station!.toLowerCase(), f.caseNumber, year ?? ''].join('|');
  return {
    cnr: snap.cnr,
    state,
    station,
    stationCode,
    district,
    firNumber: f.caseNumber,
    year,
    key,
  };
}
type Ctx = Awaited<ReturnType<typeof firContext>>;

const query = (c: Ctx) => ({
  state: c.state,
  firNumber: c.firNumber,
  year: c.year ?? undefined,
  ...(c.stationCode
    ? { stationCode: c.stationCode }
    : { station: c.station!, district: c.district ?? undefined }),
});

async function upsertFir(c: Ctx) {
  return db
    .insertInto('court_firs')
    .values({
      fir_key: c.key,
      state_code: c.state,
      station: c.station,
      station_code: c.stationCode,
      district: c.district,
      fir_number: c.firNumber,
      fir_year: c.year,
    })
    .onConflict((oc) => oc.column('fir_key').doUpdateSet({ updated_at: new Date() }))
    .returningAll()
    .executeTakeFirstOrThrow();
}
type FirRow = Awaited<ReturnType<typeof upsertFir>>;

function view(r: FirRow) {
  return {
    id: r.id,
    status: r.status as 'none' | 'fetching' | 'ready' | 'unavailable',
    lookupStatus: r.lookup_status,
    fir: r.lookup as unknown,
    stored: r.file_id !== null,
    label: FIR_LABEL,
    error: r.error,
  };
}

function mapLookupError(err: unknown): never {
  if (err instanceof CourtProviderError) {
    if (err.status === 409 || err.status === 404 || err.status === 400) {
      const code =
        err.code === 'AMBIGUOUS_STATION' || err.code === 'UNKNOWN_STATION'
          ? err.code
          : 'FIR_LOOKUP_FAILED';
      throw new AppError(
        422,
        code,
        'We could not find this police station. Pick it from the list.',
        {
          details: {
            candidates: Array.isArray((err.details as { candidates?: unknown })?.candidates)
              ? (err.details as { candidates: unknown[] }).candidates.slice(0, 10)
              : (err.details ?? null),
          },
        },
      );
    }
    throw providerFailed();
  }
  throw err;
}

/** POST /v1/cases/:id/fir/lookup: free check whether a copy exists. */
export async function lookupFir(userId: string, caseId: string, body: z.infer<typeof firBody>) {
  if (!courtFlags.firPdf() || !providerEnabled()) throw firOff();
  const c = await firContext(userId, caseId, body);
  const row = await upsertFir(c);
  try {
    const d = await courtProvider.call<Record<string, unknown>>({
      endpoint: 'fir.lookup',
      path: paths.firLookup(),
      query: query(c),
      trigger: 'user',
      userId,
      ref: c.key.slice(0, 120),
      store: async (r) => (r.data ?? {}) as Record<string, unknown>,
    });
    const fir = (d.fir ?? null) as Record<string, unknown> | null;
    const updated = await db
      .updateTable('court_firs')
      .set({
        lookup_status: str(d.status, 40),
        lookup: JSON.stringify(fir) as unknown as Json,
        provider_fir_id: str(fir?.firId, 40) ?? row.provider_fir_id,
        looked_up_at: new Date(),
        updated_at: new Date(),
      })
      .where('id', '=', row.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    return view(updated);
  } catch (err) {
    mapLookupError(err);
  }
}

async function link(
  row: FirRow,
  userId: string,
  caseId: string | null,
  servedFrom: 'provider' | 'storage',
) {
  const f = await storedPdf(row.file_id);
  if (!f) throw firUnavailable('The FIR copy is not available right now.');
  await db
    .insertInto('court_fir_downloads')
    .values({ fir_id: row.id, user_id: userId, case_id: caseId, served_from: servedFrom })
    .execute();
  const l = storage.downloadUrl(f, { ttlSec: LINK_TTL_SEC });
  return {
    ...view(row),
    url: l.url,
    expiresAt: l.expiresAt.toISOString(),
    servedFrom,
    sizeBytes: f.sizeBytes,
  };
}

/** Stores the bytes once (shared) and marks the FIR ready. */
async function saveFirPdf(firId: string, bytes: Buffer, providerFirId: string | null) {
  const saved = await savePdf(bytes, 'fir_pdf');
  return db
    .updateTable('court_firs')
    .set({
      file_id: saved.id,
      sha256: saved.sha256,
      size_bytes: bytes.length,
      status: 'ready',
      fetched_at: new Date(),
      error: null,
      next_poll_at: null,
      ...(providerFirId && { provider_fir_id: providerFirId }),
      updated_at: new Date(),
    })
    .where('id', '=', firId)
    .returningAll()
    .executeTakeFirstOrThrow();
}

type PdfResult =
  { kind: 'pdf'; row: FirRow } | { kind: 'fetching'; row: FirRow; retryAfterSec: number };

/** One paid PDF call (by firId when known): PDF → stored; 202 → fetching. */
async function downloadPdf(
  row: FirRow,
  userId: string | null,
  c: Ctx | null,
  entitlement: boolean,
): Promise<PdfResult> {
  const byId = row.provider_fir_id;
  return courtProvider.call<PdfResult>({
    endpoint: 'fir.pdf',
    path: byId ? paths.firPdfById(byId) : paths.firPdf(),
    query: byId || !c ? undefined : query(c),
    trigger: 'user',
    userId,
    ref: row.fir_key.slice(0, 120),
    dedupeKey: row.fir_key,
    cached: async () => {
      const cur = await db
        .selectFrom('court_firs')
        .selectAll()
        .where('id', '=', row.id)
        .executeTakeFirstOrThrow();
      return cur.file_id && (await storedPdf(cur.file_id)) ? { kind: 'pdf', row: cur } : null;
    },
    ...(entitlement && { entitlement: 'firPdfDownloadsPerMonth' as const }),
    maxWaitMs: 10_000,
    // Charged only when the PDF arrives (202 = nothing charged).
    charge: (r) => ({ charged: r.status === 200 && !!r.bytes && isPdf(r.bytes) }),
    store: async (r) => {
      if (r.status === 200 && r.bytes && isPdf(r.bytes)) {
        return { kind: 'pdf', row: await saveFirPdf(row.id, r.bytes, null) };
      }
      if (r.status === 202) {
        const d = (r.data ?? {}) as Record<string, unknown>;
        const retry = typeof d.retryAfterSeconds === 'number' ? d.retryAfterSeconds : 60;
        const updated = await db
          .updateTable('court_firs')
          .set({
            status: 'fetching',
            fetch_request_id: str(d.fetchRequestId, 40),
            fetch_started_at: sql<Date>`coalesce(fetch_started_at, now())`,
            next_poll_at: new Date(Date.now() + Math.max(firTiming.pollMs, retry * 1000)),
            updated_at: new Date(),
          })
          .where('id', '=', row.id)
          .returningAll()
          .executeTakeFirstOrThrow();
        return { kind: 'fetching', row: updated, retryAfterSec: retry };
      }
      throw firUnavailable('The FIR copy is not available right now.');
    },
  });
}

/** GET /v1/cases/:id/fir/pdf: stored → free link; else buy (or start the portal fetch). */
export async function firPdf(userId: string, caseId: string) {
  if (!courtFlags.firPdf()) throw firOff();
  const c = await firContext(userId, caseId);
  let row = await upsertFir(c);
  if (row.file_id && (await storedPdf(row.file_id)))
    return { status: 200, body: await link(row, userId, caseId, 'storage') };
  if (!providerEnabled()) throw firOff();
  if (row.status === 'fetching') {
    await addWaiting(row.id, userId);
    return { status: 202, body: { ...view(row), retryAfterSec: 60 } };
  }
  if (row.status !== 'fetching' && !row.fetch_started_at) {
    const today = await db
      .selectFrom('court_firs')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('fetch_started_at', '>=', istMidnight(todayIst()))
      .executeTakeFirstOrThrow();
    if (Number(today.n) >= FIR_DAILY_FETCHES) throw dailyLimit();
  }
  try {
    const r = await downloadPdf(row, userId, c, true);
    row = r.row;
    if (r.kind === 'fetching') {
      await db
        .updateTable('court_firs')
        .set({ requested_by: userId })
        .where('id', '=', row.id)
        .execute();
      await addWaiting(row.id, userId);
      return { status: 202, body: { ...view(row), retryAfterSec: r.retryAfterSec } };
    }
    return { status: 200, body: await link(row, userId, caseId, 'provider') };
  } catch (err) {
    if (err instanceof CourtProviderError) {
      if (err.status === 404) {
        await db
          .updateTable('court_firs')
          .set({ status: 'unavailable', error: err.code, updated_at: new Date() })
          .where('id', '=', row.id)
          .execute();
        throw firUnavailable();
      }
      if (err.status === 429) throw dailyLimit();
      if (err.status === 400 || err.status === 409) mapLookupError(err);
      throw providerFailed();
    }
    throw err;
  }
}

async function addWaiting(id: string, userId: string) {
  await db
    .updateTable('court_firs')
    .set({
      waiting_users: sql<
        string[]
      >`(select array_agg(distinct u) from unnest(waiting_users || array[${userId}]::uuid[]) u)`,
    })
    .where('id', '=', id)
    .execute();
}

/** The job: FIRs being fetched from the police portal → free status → READY → download → push. */
export async function pollFirFetches(): Promise<{ polled: number; ready: number }> {
  if (!courtFlags.firPdf() || !providerEnabled()) return { polled: 0, ready: 0 };
  const due = await db
    .selectFrom('court_firs')
    .selectAll()
    .where('status', '=', 'fetching')
    .where('next_poll_at', '<=', new Date())
    .orderBy('next_poll_at')
    .limit(10)
    .execute();
  let ready = 0;
  for (const row of due) {
    try {
      if (
        row.fetch_started_at &&
        Date.now() - new Date(row.fetch_started_at).getTime() > firTiming.maxPollHours * 3_600_000
      ) {
        await db
          .updateTable('court_firs')
          .set({ status: 'unavailable', error: 'FETCH_TIMEOUT', updated_at: new Date() })
          .where('id', '=', row.id)
          .execute();
        continue;
      }
      const s = await courtProvider.call<Record<string, unknown>>({
        endpoint: 'fir.requestStatus',
        path: paths.firRequest(row.fetch_request_id ?? ''),
        trigger: 'job',
        ref: row.fir_key.slice(0, 120),
        store: async (r) => (r.data ?? {}) as Record<string, unknown>,
      });
      const status = str(s.status, 40);
      const firId = str(s.firId, 40);
      if (status === 'READY' && firId) {
        await db
          .updateTable('court_firs')
          .set({ provider_fir_id: firId })
          .where('id', '=', row.id)
          .execute();
        const r = await downloadPdf(
          { ...row, provider_fir_id: firId },
          row.requested_by,
          null,
          false,
        );
        if (r.kind === 'pdf') {
          ready += 1;
          await pushReady(r.row);
          continue;
        }
      } else if (status && /FAIL|NOT_FOUND|WITHHELD/.test(status)) {
        await db
          .updateTable('court_firs')
          .set({ status: 'unavailable', error: status, updated_at: new Date() })
          .where('id', '=', row.id)
          .execute();
        continue;
      }
      const retry = typeof s.retryAfterSeconds === 'number' ? s.retryAfterSeconds : 60;
      await db
        .updateTable('court_firs')
        .set({ next_poll_at: new Date(Date.now() + Math.max(firTiming.pollMs, retry * 1000)) })
        .where('id', '=', row.id)
        .execute();
    } catch (err) {
      logger.warn({ err }, 'fir fetch poll failed');
      await db
        .updateTable('court_firs')
        .set({ next_poll_at: new Date(Date.now() + firTiming.pollMs * 4) })
        .where('id', '=', row.id)
        .execute();
    }
  }
  return { polled: due.length, ready };
}

async function pushReady(row: FirRow) {
  const watches = await db
    .selectFrom('cnr_watches as w')
    .innerJoin('court_case_snapshots as s', 's.cnr', 'w.cnr')
    .select(['w.advocate_id', 'w.case_id'])
    .where('w.status', '=', 'active')
    .where(
      'w.advocate_id',
      'in',
      row.waiting_users.length ? row.waiting_users : ['00000000-0000-0000-0000-000000000000'],
    )
    .where(sql<boolean>`s.data->'firDetails'->>'caseNumber' = ${row.fir_number}`)
    .execute();
  for (const w of watches) {
    await notify('court.fir_ready', {
      recipients: [w.advocate_id],
      data: { caseId: w.case_id },
      dedupeKey: `fir:${row.id}:${w.advocate_id}`,
    });
  }
}

// --- Routes ---------------------------------------------------------------------------------------
const guard = [authenticate(), allow(['advocate'], { verified: true })];
const firLimit = rateLimit({
  name: 'court-fir',
  limit: 30,
  windowSec: 3600,
  key: (req) => req.auth?.userId,
});
/** Mounted at /v1/cases. */
export const caseFirRouter = Router();
caseFirRouter.post(
  '/:id/fir/lookup',
  ...guard,
  firLimit,
  validate({ params: caseParams, body: firBody }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    sendResource(
      res,
      await lookupFir(requireAuth(req).userId, req.params.id, req.body as z.infer<typeof firBody>),
    );
  }),
);
caseFirRouter.get(
  '/:id/fir/pdf',
  ...guard,
  firLimit,
  validate({ params: caseParams }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    const r = await firPdf(requireAuth(req).userId, req.params.id);
    sendResource(res, r.body, r.status);
  }),
);

const nul = z.string().nullable();
export const firView = z.object({
  id: z.string().uuid(),
  status: z
    .enum(['none', 'fetching', 'ready', 'unavailable'])
    .describe('fetching = being fetched from the police portal (push when ready)'),
  lookupStatus: nul.describe('AVAILABLE | FETCHABLE | FETCHING | NOT_DOWNLOADED | WITHHELD …'),
  fir: z.unknown().describe('FIR details from the lookup (station, number, year, pages)'),
  stored: z.boolean(),
  label: z.literal(FIR_LABEL),
  error: nul,
});
export const firPdfResponse = firView.extend({
  url: z.string().describe('Signed link, valid 5 minutes'),
  expiresAt: z.string(),
  servedFrom: z.enum(['provider', 'storage']),
  sizeBytes: z.number(),
});
export const firFetchingResponse = firView.extend({ retryAfterSec: z.number() });
