import { sql } from 'kysely';
import { likeEscape } from '../../lib/search.js';
import type { Executor } from '../auth/auth.repo.js';

/** The shared court item: courts c + its parent p. */
const itemQuery = (db: Executor) =>
  db
    .selectFrom('courts as c')
    .leftJoin('courts as p', 'p.id', 'c.parent_court_id')
    .select([
      'c.id',
      'c.name',
      'c.kind',
      'c.district',
      'c.state',
      'c.city',
      'c.taluka',
      'c.is_active',
      'p.id as parent_id',
      'p.name as parent_name',
      'p.kind as parent_kind',
    ]);

export type CourtItemRow = Awaited<ReturnType<typeof findCourtItemRows>>[number];

export interface CourtListFilters {
  hasLiveStream?: boolean;
  q?: string;
  state?: string;
  district?: string;
  kind?: string[];
  highCourtId?: string;
  /** Admin lists: true = active only (default), false = inactive only, undefined = both. */
  active?: boolean;
  after?: { name: string; id: string };
  limit: number;
}

/**
 * Courts sorted by name (then id), keyset-paginated: `after` is the last (name, id) seen.
 * Fetches limit + 1 rows so the caller can tell whether another page exists.
 */
export async function listCourts(db: Executor, f: CourtListFilters) {
  let query = itemQuery(db);
  if (f.active !== undefined) query = query.where('c.is_active', '=', f.active);
  if (f.q) {
    // Every word must appear somewhere in name / complex name / district / taluka / city / state
    // ("pune civil" finds "Civil Court, Pune"). search_text is lower-cased and trigram-indexed (018).
    for (const word of new Set(
      f.q
        .toLowerCase()
        .split(/[\s,]+/)
        .filter(Boolean),
    )) {
      query = query.where('c.search_text', 'like', `%${likeEscape(word)}%`);
    }
  }
  if (f.state) query = query.where(sql<boolean>`lower(c.state) = lower(${f.state})`);
  if (f.district) query = query.where(sql<boolean>`lower(c.district) = lower(${f.district})`);
  if (f.kind?.length) query = query.where('c.kind', 'in', f.kind);
  // Module 17-4b: only courts with at least one active, working live-stream link.
  if (f.hasLiveStream) {
    query = query.where(
      sql<boolean>`exists (select 1 from court_live_streams ls where ls.court_id = c.id and ls.is_active and ls.status = 'active' and ls.deleted_at is null)`,
    );
  }
  if (f.highCourtId) {
    const id = f.highCourtId;
    query = query.where((eb) => eb.or([eb('c.id', '=', id), eb('c.parent_court_id', '=', id)]));
  }
  if (f.after) {
    const { name, id } = f.after;
    query = query.where(sql<boolean>`(c.name, c.id) > (${name}, ${id}::uuid)`);
  }
  return query
    .orderBy('c.name')
    .orderBy('c.id')
    .limit(f.limit + 1)
    .execute();
}

/** Item rows for these ids (any status; the caller decides about inactive courts). */
export async function findCourtItemRows(db: Executor, ids: string[]) {
  if (ids.length === 0) return [];
  return itemQuery(db).where('c.id', 'in', ids).execute();
}

/**
 * THE active-court check used everywhere a user picks a court (enrolment, advocate profile,
 * holidays): unknown or inactive → undefined.
 */
export async function findActiveCourt(db: Executor, id: string) {
  return db
    .selectFrom('courts')
    .select(['id', 'name', 'kind', 'state'])
    .where('id', '=', id)
    .where('is_active', '=', true)
    .executeTakeFirst();
}

const selectFull = (db: Executor) =>
  db
    .selectFrom('courts')
    .selectAll()
    .select([
      sql<number | null>`ST_Y(location::geometry)`.as('lat'),
      sql<number | null>`ST_X(location::geometry)`.as('lng'),
    ]);

/** Every column of one court, with lat/lng split out of the geography point. */
export async function findCourtFull(db: Executor, id: string) {
  return selectFull(db).where('id', '=', id).executeTakeFirst();
}

/** Every court, full rows (imports compare against the whole directory; it is small). */
export async function listAllCourtsFull(db: Executor) {
  return selectFull(db).execute();
}
export type CourtFullRow = NonNullable<Awaited<ReturnType<typeof findCourtFull>>>;

export interface ChainRow {
  id: string;
  name: string;
  kind: string;
  is_active: boolean;
  saturday_rule: string;
  subordinate_saturday_rule: string;
  website_url: string | null;
  cause_list_url: string | null;
  depth: number;
}

/** The court and its ancestors (parent, grandparent, …), nearest first. Depth-capped against loops. */
export async function findChain(db: Executor, id: string): Promise<ChainRow[]> {
  const { rows } = await sql<ChainRow>`
    with recursive chain as (
      select id, name, kind, is_active, saturday_rule, subordinate_saturday_rule, website_url, cause_list_url,
             parent_court_id, 0 as depth
      from courts where id = ${id}
      union all
      select c.id, c.name, c.kind, c.is_active, c.saturday_rule, c.subordinate_saturday_rule, c.website_url, c.cause_list_url,
             c.parent_court_id, chain.depth + 1
      from courts c join chain on c.id = chain.parent_court_id
      where chain.depth < 6
    )
    select id, name, kind, is_active, saturday_rule, subordinate_saturday_rule, website_url, cause_list_url, depth
    from chain order by depth
  `.execute(db);
  return rows;
}

/** The active Supreme Court row (for the links group). */
export async function findSupremeCourt(db: Executor) {
  return db
    .selectFrom('courts')
    .select(['id', 'name', 'website_url'])
    .where('kind', '=', 'supreme_court')
    .where('is_active', '=', true)
    .orderBy('name')
    .limit(1)
    .executeTakeFirst();
}

// ---------------------------------------------------------------------------------------------
// Holidays
// ---------------------------------------------------------------------------------------------

const HOLIDAY_COLUMNS = [
  'id',
  'date',
  'end_date',
  'name',
  'kind',
  'state',
  'court_id',
  'applies_to',
  'filing_open',
  'source_url',
] as const;

export type HolidayRow = Awaited<ReturnType<typeof listHolidays>>[number];

export type HolidayFilter =
  /** Rows that apply to one court: its own rows + national/state rows for its tier. */
  | { court: { id: string; state: string; tier: 'supreme' | 'high_court' | 'subordinate' } }
  /** National rows, plus one state's rows when given. */
  | { state?: string }
  /** Admin: everything in the range. */
  | { all: true };

/** Rows overlapping [from, to], sorted by date then name. */
export async function listHolidays(db: Executor, from: string, to: string, filter: HolidayFilter) {
  let query = db
    .selectFrom('court_holidays')
    .select(HOLIDAY_COLUMNS)
    .where('date', '<=', to)
    .where(sql<boolean>`coalesce(end_date, date) >= ${from}::date`);

  if ('court' in filter) {
    const { id, state, tier } = filter.court;
    const tiers = tier === 'supreme' ? ['all'] : ['all', tier];
    query = query.where((eb) =>
      eb.or([
        eb('court_id', '=', id),
        eb.and([
          eb('court_id', 'is', null),
          eb.or([eb('state', 'is', null), eb('state', '=', state)]),
          eb('applies_to', 'in', tiers),
        ]),
      ]),
    );
  } else if (!('all' in filter)) {
    const state = filter.state;
    query = query.where('court_id', 'is', null);
    query = state
      ? query.where((eb) =>
          eb.or([eb('state', 'is', null), sql<boolean>`lower(state) = lower(${state})`]),
        )
      : query.where('state', 'is', null);
  }
  return query.orderBy('date').orderBy('name').orderBy('id').execute();
}

export async function findHoliday(db: Executor, id: string) {
  return db
    .selectFrom('court_holidays')
    .select(HOLIDAY_COLUMNS)
    .where('id', '=', id)
    .executeTakeFirst();
}
