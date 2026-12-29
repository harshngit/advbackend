import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { notBlockedSql } from '../../lib/blocks.js';
import { decodeCursor, encodeCursor, isUuidValue, type CursorValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { containsPattern } from '../../lib/search.js';
import type { DirectoryRow } from '../advocates/locations.repo.js';
import { toCards } from '../advocates/nearby.service.js';
import { findCourtItemRows } from '../courts/courts.repo.js';
import { toCourtItem } from '../courts/courts.service.js';
import { liveFieldsOf, liveLinksFor } from '../court-data/live-links.js';
import type {
  AdvocatesQuery,
  CourtsQuery,
  DirectoryAdvocate,
  DirectoryCourt,
} from './bar-directory.schemas.js';

/**
 * Module 20b — bar directory by court (plans/20-library.md). Each court → the app-verified
 * advocates whose PRIMARY court it is. Only who the Nearby directory would show: verified, active,
 * not being deleted, not blocked either way, plus the caller. Public card fields only: never phone,
 * email, address or enrolment number. A → Z, no ranking.
 */
function listed(me: string) {
  return db
    .selectFrom('advocate_profiles as ap')
    .innerJoin('users as u', 'u.id', 'ap.user_id')
    .where('ap.status', '=', 'verified')
    .where('ap.primary_court_id', 'is not', null)
    .where('u.status', '=', 'active')
    .where('u.deleted_at', 'is', null)
    .where('u.deletion_requested_at', 'is', null)
    .where((eb) => eb.or([eb('u.id', '=', me), notBlockedSql(me, 'u.id')]));
}

const nameKey = (v: CursorValue) => typeof v === 'string' && v.length <= 400;

async function myCourt(me: string): Promise<string | null> {
  const r = await db
    .selectFrom('advocate_profiles')
    .select('primary_court_id')
    .where('user_id', '=', me)
    .executeTakeFirst();
  return r?.primary_court_id ?? null;
}

/** GET /v1/bar-directory/courts: courts with at least one listed advocate; mine first. */
export async function listCourts(me: string, q: CourtsQuery) {
  const after = q.cursor ? decodeCursor(q.cursor, [nameKey, isUuidValue]) : null;
  const mine = await myCourt(me);
  const counts = listed(me)
    .select(['ap.primary_court_id as court_id', sql<string>`count(*)`.as('n')])
    .groupBy('ap.primary_court_id');
  const base = db
    .selectFrom(counts.as('x'))
    .innerJoin('courts as c', 'c.id', 'x.court_id')
    .select(['c.id', 'c.name', 'x.n', sql<string>`lower(c.name)`.as('name_key')])
    .where('c.is_active', '=', true)
    .$if(q.q !== undefined, (b) => b.where('c.name', 'ilike', containsPattern(q.q!)))
    .$if(q.state !== undefined, (b) => b.where('c.state', 'ilike', containsPattern(q.state!)))
    .$if(q.district !== undefined, (b) =>
      b.where('c.district', 'ilike', containsPattern(q.district!)),
    );

  const first = !after && mine ? await base.where('c.id', '=', mine).executeTakeFirst() : undefined;
  const rows = await base
    .$if(mine !== null, (b) => b.where('c.id', '!=', mine!))
    .$if(after !== null, (b) =>
      b.where(sql<boolean>`(lower(c.name), c.id) > (${after![0]}, ${after![1]}::uuid)`),
    )
    .orderBy(sql`lower(c.name)`)
    .orderBy('c.id')
    .limit(q.limit + 1)
    .execute();
  const more = rows.length > q.limit;
  const pageRows = rows.slice(0, q.limit);
  const all = first ? [first, ...pageRows] : pageRows;
  const live = await liveLinksFor(all.map((r) => r.id));
  const courts = new Map(
    (
      await findCourtItemRows(
        db,
        all.map((r) => r.id),
      )
    ).map((c) => [c.id, { ...toCourtItem(c), ...liveFieldsOf(live, c.id) }]),
  );
  const items: DirectoryCourt[] = all.map((r) => ({
    court: courts.get(r.id)!,
    advocateCount: Number(r.n),
    isMine: r.id === mine,
  }));
  const last = pageRows.at(-1);
  return { items, nextCursor: more && last ? encodeCursor([last.name_key, last.id]) : null };
}

/** GET /v1/bar-directory/courts/:courtId/advocates: the court's listed advocates, A → Z. */
export async function listCourtAdvocates(me: string, courtId: string, q: AdvocatesQuery) {
  const court = await db
    .selectFrom('courts')
    .select('id')
    .where('id', '=', courtId)
    .where('is_active', '=', true)
    .executeTakeFirst();
  if (!court) throw AppError.notFound('Court not found.');
  const after = q.cursor ? decodeCursor(q.cursor, [nameKey, isUuidValue]) : null;
  const nameSql = sql<string>`lower(coalesce(u.full_name, ap.roll_name, ''))`;
  const rows = (await listed(me)
    .select([
      'u.id',
      'u.full_name',
      'ap.roll_name',
      'u.avatar_file_id',
      'u.languages',
      'ap.bio',
      'ap.enrolment_year',
      'ap.practice_areas',
      'ap.primary_court_id',
      'ap.chamber_area',
      'ap.chamber_city',
      'ap.bar_association',
      'ap.available',
      'ap.stats_sos_responded',
      sql<number | null>`null::int`.as('bucket'),
      nameSql.as('name_key'),
    ])
    .where('ap.primary_court_id', '=', courtId)
    .$if(q.q !== undefined, (b) =>
      b.where((eb) =>
        eb.or([
          eb('u.full_name', 'ilike', containsPattern(q.q!)),
          eb('ap.roll_name', 'ilike', containsPattern(q.q!)),
        ]),
      ),
    )
    .$if(after !== null, (b) =>
      b.where(sql<boolean>`(${nameSql}, u.id) > (${after![0]}, ${after![1]}::uuid)`),
    )
    .orderBy(nameSql)
    .orderBy('u.id')
    .limit(q.limit + 1)
    .execute()) as (DirectoryRow & { name_key: string })[];
  const more = rows.length > q.limit;
  const pageRows = rows.slice(0, q.limit);
  const cards = await toCards(pageRows);
  const items: DirectoryAdvocate[] = cards.map((c) => ({ ...c, isMe: c.id === me }));
  const last = pageRows.at(-1);
  return { items, nextCursor: more && last ? encodeCursor([last.name_key, last.id]) : null };
}
