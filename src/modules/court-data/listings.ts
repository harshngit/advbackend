import { sql } from 'kysely';
import { z } from 'zod';
import { db } from '../../db/kysely.js';
import type { Json } from '../../db/types.js';
import { AppError } from '../../lib/errors.js';
import { addCalendarDays, todayIst } from '../../lib/istDate.js';
import { logger } from '../../lib/logger.js';
import { notify } from '../notifications/notify.js';
import { CourtProviderError, courtProvider, providerEnabled } from './provider/gate.js';
import { paths } from './provider/endpoints.js';
import { COURT_SOURCE_LABEL } from './snapshot.js';

/**
 * Module 17-3: "My cases today". Every morning at 06:30 IST one CNR batch call per ≤ 100 distinct
 * linked CNRs with a hearing today / tomorrow (Part B: POST /causelist/cnr/batch, charged per
 * distinct CNR) → court_listings (shared) → one push per linked advocate with the court room,
 * item no., judge and list type. A CNR is checked at most once per India day.
 */
export const BATCH_MAX = 100;

const str = (v: unknown, max = 200): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};
const int = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : NaN;
  return Number.isInteger(n) && n >= 0 && n < 1_000_000 ? n : null;
};
const strings = (v: unknown): string[] =>
  (Array.isArray(v) ? v : typeof v === 'string' ? [v] : [])
    .map((x) => str(x))
    .filter((x): x is string => x !== null)
    .slice(0, 10);

export interface Listing {
  cnr: string;
  date: string;
  courtNo: string | null;
  listingNo: number | null;
  judges: string[];
  courtName: string | null;
  listType: string | null;
  listingFor: string | null;
  bench: string | null;
  raw: unknown;
}

/** One batch result entry → our listing (null = not listed / odd data). */
export function normaliseListing(entry: unknown): Listing | null {
  const e = (entry ?? {}) as Record<string, unknown>;
  const cnr = str(e.cnr, 16);
  const n = (e.nextListing ?? null) as Record<string, unknown> | null;
  if (!cnr || !/^[A-Z]{4}[0-9]{12}$/.test(cnr) || e.hasCauselist !== true || !n) return null;
  const date = typeof n.date === 'string' ? n.date.slice(0, 10) : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  return {
    cnr,
    date,
    courtNo: str(n.courtNo, 20),
    listingNo: int(n.listingNo),
    judges: strings(n.judge),
    courtName: str(n.courtName, 300),
    listType: str(n.listType, 60),
    listingFor: str(n.listingFor, 200),
    bench: str(n.bench, 40),
    raw: n,
  };
}

/** Distinct linked CNRs with a hearing today or tomorrow that were not checked today. */
export async function cnrsToCheck(day: string): Promise<string[]> {
  const tomorrow = addCalendarDays(day, 1);
  const rows = await db
    .selectFrom('cnr_watches as w')
    .innerJoin('cases as c', (j) =>
      j.onRef('c.id', '=', 'w.case_id').on('c.deleted_at', 'is', null).on('c.disposed', '=', false),
    )
    .leftJoin('court_case_snapshots as s', 's.cnr', 'w.cnr')
    .leftJoin('court_listing_checks as k', 'k.cnr', 'w.cnr')
    .select('w.cnr')
    .distinct()
    .where('w.status', '=', 'active')
    .where((eb) => eb.or([eb('k.checked_day', 'is', null), eb('k.checked_day', '<', day)]))
    .where((eb) =>
      eb.or([
        eb(sql<string>`s.data->>'nextHearingDate'`, 'in', [day, tomorrow]),
        eb.exists(
          eb
            .selectFrom('hearings as h')
            .select('h.id')
            .whereRef('h.case_id', '=', 'w.case_id')
            .where('h.date', 'in', [day, tomorrow]),
        ),
      ]),
    )
    .orderBy('w.cnr')
    .limit(5000)
    .execute();
  return rows.map((r) => r.cnr.trim());
}

async function saveListings(day: string, cnrs: string[], data: unknown): Promise<Listing[]> {
  const listings = (Array.isArray(data) ? data : [])
    .map(normaliseListing)
    .filter((l): l is Listing => l !== null && cnrs.includes(l.cnr) && l.date >= day);
  await db.transaction().execute(async (trx) => {
    for (const l of listings) {
      const v = {
        court_no: l.courtNo,
        listing_no: l.listingNo,
        judges: l.judges,
        court_name: l.courtName,
        list_type: l.listType,
        listing_for: l.listingFor,
        bench: l.bench,
        raw: JSON.stringify(l.raw) as unknown as Json,
        checked_at: new Date(),
        updated_at: new Date(),
      };
      await trx
        .insertInto('court_listings')
        .values({ cnr: l.cnr, listing_date: l.date, ...v })
        .onConflict((oc) => oc.columns(['cnr', 'listing_date']).doUpdateSet(v))
        .execute();
    }
    for (const cnr of cnrs) {
      const has = listings.some((l) => l.cnr === cnr);
      await trx
        .insertInto('court_listing_checks')
        .values({ cnr, checked_day: day, has_listing: has })
        .onConflict((oc) =>
          oc
            .column('cnr')
            .doUpdateSet({ checked_day: day, has_listing: has, checked_at: new Date() }),
        )
        .execute();
    }
  });
  return listings;
}

/**
 * The court's room / item no. on the advocate's hearing of that date — only where they are still
 * empty (what the advocate typed is never changed).
 */
async function fillHearings(l: Listing) {
  await db
    .updateTable('hearings as h')
    .set((eb) => ({
      courtroom: sql<string | null>`coalesce(${eb.ref('h.courtroom')}, ${l.courtNo})`,
      item_no: sql<number | null>`coalesce(${eb.ref('h.item_no')}, ${l.listingNo}::int)`,
      updated_at: new Date(),
    }))
    .where('h.date', '=', l.date)
    .where((eb) => eb.or([eb('h.courtroom', 'is', null), eb('h.item_no', 'is', null)]))
    .where(
      'h.case_id',
      'in',
      db
        .selectFrom('cnr_watches')
        .select('case_id')
        .where('cnr', '=', l.cnr)
        .where('status', '=', 'active')
        .where('case_id', 'is not', null) as never,
    )
    .execute();
}

async function pushListing(l: Listing): Promise<number> {
  const watches = await db
    .selectFrom('cnr_watches as w')
    .innerJoin('cases as c', (j) =>
      j.onRef('c.id', '=', 'w.case_id').on('c.deleted_at', 'is', null),
    )
    .select(['w.advocate_id', 'w.case_id', 'c.title'])
    .where('w.cnr', '=', l.cnr)
    .where('w.status', '=', 'active')
    .execute();
  for (const w of watches) {
    await notify('court.listed_today', {
      recipients: [w.advocate_id],
      data: { caseId: w.case_id },
      context: {
        caseTitle: w.title,
        courtNo: l.courtNo,
        listingNo: l.listingNo,
        judge: l.judges.join(', ') || null,
        listType: l.listType,
      },
      dedupeKey: `listed:${l.cnr}:${l.date}:${w.advocate_id}`,
    });
  }
  return watches.length;
}

/** The 06:30 IST job. Stops (keeps the rest for tomorrow) when the budget / limiter says no. */
export async function runCauseListCheck(day = todayIst(), batchMax = BATCH_MAX) {
  if (!providerEnabled()) return { skipped: 'provider off' };
  const cnrs = await cnrsToCheck(day);
  let checked = 0;
  let listedToday = 0;
  let pushes = 0;
  let stopped: string | null = null;
  for (let i = 0; i < cnrs.length; i += batchMax) {
    const batch = cnrs.slice(i, i + batchMax);
    let listings: Listing[];
    try {
      listings = await courtProvider.call<Listing[]>({
        endpoint: 'causelist.cnrBatch',
        path: paths.cnrBatch(),
        body: { cnrs: batch },
        trigger: 'job',
        units: batch.length,
        ref: `batch:${day}:${i / batchMax}`,
        store: (r) => saveListings(day, batch, r.data),
      });
    } catch (err) {
      stopped =
        err instanceof AppError
          ? err.code
          : err instanceof CourtProviderError
            ? `provider ${err.status}`
            : 'error';
      logger.warn({ err, day }, 'cause list check stopped');
      break;
    }
    checked += batch.length;
    for (const l of listings) {
      if (l.date !== day) continue;
      listedToday += 1;
      await fillHearings(l).catch((err) => logger.warn({ err }, 'listing → hearing failed'));
      pushes += await pushListing(l);
    }
  }
  return { due: cnrs.length, checked, listedToday, pushes, stopped };
}

// --- GET /v1/court-cases/today ------------------------------------------------------------------
export const todayQuery = z
  .object({
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.')
      .optional(),
  })
  .strict();

export async function myListings(userId: string, date?: string) {
  const today = todayIst();
  const day = date ?? today;
  if (day < today || day > addCalendarDays(today, 7)) {
    throw AppError.validation([
      {
        location: 'query',
        path: 'date',
        message: 'Pick today or a day in the next 7 days.',
        code: 'custom',
      },
    ]);
  }
  const rows = await db
    .selectFrom('court_listings as l')
    .innerJoin('cnr_watches as w', (j) =>
      j.onRef('w.cnr', '=', 'l.cnr').on('w.advocate_id', '=', userId).on('w.status', '=', 'active'),
    )
    .innerJoin('cases as c', (j) =>
      j.onRef('c.id', '=', 'w.case_id').on('c.deleted_at', 'is', null),
    )
    .select([
      'c.id as case_id',
      'c.title',
      'l.cnr',
      'l.listing_date',
      'l.court_no',
      'l.listing_no',
      'l.judges',
      'l.court_name',
      'l.list_type',
      'l.listing_for',
      'l.checked_at',
    ])
    .where('l.listing_date', '=', day)
    .orderBy(sql`nullif(regexp_replace(l.court_no, '[^0-9]', '', 'g'), '')::int`, (ob) =>
      ob.asc().nullsLast(),
    )
    .orderBy('l.court_no')
    .orderBy('l.listing_no', (ob) => ob.asc().nullsLast())
    .limit(500)
    .execute();
  return rows.map((r) => ({
    caseId: r.case_id,
    caseTitle: r.title,
    cnr: r.cnr,
    date: String(r.listing_date).slice(0, 10),
    courtNo: r.court_no,
    listingNo: r.listing_no,
    judges: r.judges ?? [],
    courtName: r.court_name,
    listType: r.list_type,
    listingFor: r.listing_for,
    checkedAt: new Date(r.checked_at).toISOString(),
    source: COURT_SOURCE_LABEL,
  }));
}
