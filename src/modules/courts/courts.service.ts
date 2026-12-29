import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import type { Executor } from '../auth/auth.repo.js';
import * as repo from './courts.repo.js';
import { judgeDataFlags } from '../court-data/judges.js';
import { liveFieldsOf, liveLinksFor } from '../court-data/live-links.js';
import type {
  CourtDetail,
  CourtHolidaysQuery,
  CourtItem,
  CourtItemLive,
  HolidayAppliesTo,
  HolidayItem,
  HolidayKind,
  HolidaysQuery,
  ListCourtsQuery,
} from './courts.schemas.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodeCursor(row: { name: string; id: string }): string {
  return Buffer.from(JSON.stringify([row.name, row.id]), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): { name: string; id: string } {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'string' &&
      UUID.test(value[1])
    ) {
      return { name: value[0], id: value[1] };
    }
  } catch {
    // fall through
  }
  throw AppError.validation([
    { location: 'query', path: 'cursor', message: 'Invalid cursor.', code: 'invalid_string' },
  ]);
}

/** Holiday tier of a court: which state/national rows (applies_to) reach it. */
export function courtTier(kind: string): 'supreme' | 'high_court' | 'subordinate' {
  if (kind === 'supreme_court') return 'supreme';
  if (kind === 'high_court') return 'high_court';
  return 'subordinate';
}

/** THE court serializer, shared by the courts list, advocate profile and admin review. */
export function toCourtItem(row: repo.CourtItemRow): CourtItem {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as CourtItem['kind'],
    district: row.district,
    state: row.state,
    city: row.city,
    taluka: row.taluka,
    highCourt:
      row.parent_id && row.parent_name && row.parent_kind === 'high_court'
        ? { id: row.parent_id, name: row.parent_name }
        : null,
  };
}

/** One court as an item, in any status (e.g. a profile pointing at a court deactivated later). */
export async function getCourtItem(executor: Executor, id: string): Promise<CourtItem | null> {
  const [row] = await repo.findCourtItemRows(executor, [id]);
  return row ? toCourtItem(row) : null;
}

/** Active-court lookup shared by enrolment, the advocate profile and holidays. */
export const findActiveCourt = repo.findActiveCourt;

/**
 * GET /v1/courts. Sorted alphabetically by name, not newest first: this is a directory lookup,
 * not a feed.
 */
export async function listCourts(query: ListCourtsQuery): Promise<{
  items: (CourtItemLive & { hasJudgeData: boolean })[];
  nextCursor: string | null;
}> {
  const rows = await repo.listCourts(db, {
    q: query.q || undefined,
    state: query.state,
    district: query.district,
    kind: query.kind,
    highCourtId: query.highCourtId,
    hasLiveStream: query.hasLiveStream === 'true',
    active: true,
    after: query.cursor ? decodeCursor(query.cursor) : undefined,
    limit: query.limit,
  });
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  // Module 17-6: the court directory has courtroom judges for this court.
  const [judged, live] = await Promise.all([
    judgeDataFlags(page.map((r) => r.id)),
    liveLinksFor(page.map((r) => r.id)),
  ]);
  return {
    items: page.map((r) => ({
      ...toCourtItem(r),
      ...liveFieldsOf(live, r.id),
      hasJudgeData: judged.has(r.id),
    })),
    nextCursor: rows.length > query.limit && last ? encodeCursor(last) : null,
  };
}

const courtNotFound = () => AppError.notFound('Court not found.');

/** GET /v1/courts/:id: an active court with its links (own, High Court above it, Supreme Court). */
export async function getCourtDetail(id: string): Promise<CourtDetail> {
  const [itemRow] = await repo.findCourtItemRows(db, [id]);
  const full = await repo.findCourtFull(db, id);
  if (!itemRow || !full || !full.is_active) throw courtNotFound();

  const [chain, supreme, live] = await Promise.all([
    repo.findChain(db, id),
    repo.findSupremeCourt(db),
    liveLinksFor([id]),
  ]);
  const hc = chain.find((c) => c.depth > 0 && c.kind === 'high_court' && c.is_active);

  return {
    ...toCourtItem(itemRow),
    ...liveFieldsOf(live, id),
    address: full.address,
    pincode: full.pincode,
    phone: full.phone,
    location: full.lat !== null && full.lng !== null ? { lat: full.lat, lng: full.lng } : null,
    links: {
      court: {
        website: full.website_url,
        ecourts: full.ecourts_url,
        causeList: full.cause_list_url,
        displayBoard: full.display_board_url,
      },
      highCourt: hc
        ? { id: hc.id, name: hc.name, website: hc.website_url, causeList: hc.cause_list_url }
        : null,
      supremeCourt:
        supreme && supreme.id !== id
          ? { id: supreme.id, name: supreme.name, website: supreme.website_url }
          : null,
    },
    linksVerifiedAt: full.links_verified_at ? new Date(full.links_verified_at).toISOString() : null,
  };
}

export function toHolidayItem(row: repo.HolidayRow): HolidayItem {
  return {
    id: row.id,
    date: String(row.date),
    endDate: row.end_date ? String(row.end_date) : null,
    name: row.name,
    kind: row.kind as HolidayKind,
    scope: row.court_id ? 'court' : row.state ? 'state' : 'national',
    state: row.state,
    courtId: row.court_id,
    appliesTo: row.applies_to as HolidayAppliesTo,
    filingOpen: row.filing_open,
    sourceUrl: row.source_url,
  };
}

/** Current year in India (IST). */
export function currentYearIst(now = Date.now()): number {
  return new Date(now + 5.5 * 60 * 60 * 1000).getUTCFullYear();
}

async function activeCourtFilter(id: string) {
  const court = await repo.findActiveCourt(db, id);
  if (!court) throw courtNotFound();
  return { court: { id: court.id, state: court.state, tier: courtTier(court.kind) } };
}

/** GET /v1/courts/:id/holidays?year=: every holiday/vacation that applies to this court. */
export async function courtHolidays(
  id: string,
  query: CourtHolidaysQuery,
): Promise<{ items: HolidayItem[]; nextCursor: null }> {
  const filter = await activeCourtFilter(id);
  const year = query.year ?? currentYearIst();
  const rows = await repo.listHolidays(db, `${year}-01-01`, `${year}-12-31`, filter);
  return { items: rows.map(toHolidayItem), nextCursor: null };
}

/** GET /v1/holidays?from=&to=&state=&courtId= (range ≤ 366 days, checked by the schema). */
export async function holidays(
  query: HolidaysQuery,
): Promise<{ items: HolidayItem[]; nextCursor: null }> {
  const filter = query.courtId ? await activeCourtFilter(query.courtId) : { state: query.state };
  const rows = await repo.listHolidays(db, query.from, query.to, filter);
  return { items: rows.map(toHolidayItem), nextCursor: null };
}
