import { sql, type RawBuilder } from 'kysely';
import { NEARBY } from '../../config/nearby.js';
import { notBlockedSql } from '../../lib/blocks.js';
import { pointSql, type LatLng } from '../../lib/geo.js';
import type { Executor } from '../auth/auth.repo.js';

/**
 * Advocate locations (plans/14-nearby.md). PostGIS only: live rows in `advocate_locations`,
 * chamber points on `advocate_profiles`. No coordinates ever leave this file except through
 * `findSosCandidates` (Module 11) and `matchPoint` (Module 15d), both used server-side only.
 */

const freshCutoff = (minutes: number = NEARBY.liveFreshMinutes) =>
  sql<Date>`now() - make_interval(mins => ${minutes})`;

export async function upsertLiveLocation(
  db: Executor,
  advocateId: string,
  p: LatLng & { accuracyM: number | null; at: Date },
): Promise<void> {
  await db
    .insertInto('advocate_locations')
    .values({
      advocate_id: advocateId,
      location: pointSql(p),
      accuracy_m: p.accuracyM,
      updated_at: p.at,
    })
    .onConflict((oc) =>
      oc.column('advocate_id').doUpdateSet({
        location: pointSql(p),
        accuracy_m: p.accuracyM,
        updated_at: p.at,
      }),
    )
    .execute();
}

export async function deleteLiveLocation(db: Executor, advocateId: string): Promise<void> {
  await db.deleteFrom('advocate_locations').where('advocate_id', '=', advocateId).execute();
}

export async function liveLocationUpdatedAt(db: Executor, advocateId: string) {
  const row = await db
    .selectFrom('advocate_locations')
    .select('updated_at')
    .where('advocate_id', '=', advocateId)
    .executeTakeFirst();
  return row?.updated_at ?? null;
}

/** Deletes live rows not updated for `hours` (locations.cleanup job). */
export async function deleteStaleLiveLocations(db: Executor, hours: number, dryRun: boolean) {
  const cutoff = sql<Date>`now() - make_interval(hours => ${hours})`;
  if (dryRun) {
    const row = await db
      .selectFrom('advocate_locations')
      .select(sql<string>`count(*)`.as('n'))
      .where('updated_at', '<', cutoff)
      .executeTakeFirst();
    return Number(row?.n ?? 0);
  }
  const res = await db
    .deleteFrom('advocate_locations')
    .where('updated_at', '<', cutoff)
    .executeTakeFirst();
  return Number(res.numDeletedRows);
}

/**
 * The point used for an advocate in Nearby / search / profile: the live point snapped to a ~1 km
 * grid when sharing is on and it is fresh, otherwise the chamber point (may be null).
 */
const effectiveLocation = sql<string | null>`case
  when ap.location_sharing and al.updated_at > ${freshCutoff()}
    then ST_SnapToGrid(al.location::geometry, ${NEARBY.gridDeg}::float8)::geography
  else ap.chamber_location end`;

/** Distance bucket: 1 = within 0.5 km, 2 = within 1 km, ... (distanceKm = bucket × 0.5). */
const bucketOf = (from: RawBuilder<string>) =>
  sql<number>`greatest(1, ceil(ST_Distance(${effectiveLocation}, ${from}) / ${NEARBY.roundStepKm * 1000}::float8))::int`;

/** My own effective point, to match open client requests (never sent to anyone). */
export async function matchPoint(db: Executor, advocateId: string): Promise<LatLng | null> {
  const row = await db
    .selectFrom('advocate_profiles as ap')
    .leftJoin('advocate_locations as al', 'al.advocate_id', 'ap.user_id')
    .select([
      sql<number | null>`ST_Y((${effectiveLocation})::geometry)`.as('lat'),
      sql<number | null>`ST_X((${effectiveLocation})::geometry)`.as('lng'),
    ])
    .where('ap.user_id', '=', advocateId)
    .executeTakeFirst();
  return row && row.lat !== null && row.lng !== null ? { lat: row.lat, lng: row.lng } : null;
}

/**
 * Module 15d push: available, verified advocates near an open request whose practice areas fit
 * (`other` fits everyone), not blocked either way, not already in contact, nearest first.
 */
export async function findRequestCandidates(
  db: Executor,
  f: { requestId: string; clientId: string; matterType: string; km: number; limit: number },
): Promise<string[]> {
  const rows = await db
    .selectFrom('advocate_profiles as ap')
    .innerJoin('users as u', 'u.id', 'ap.user_id')
    .leftJoin('advocate_locations as al', 'al.advocate_id', 'ap.user_id')
    .innerJoin('open_requests as r', (j) => j.on('r.id', '=', f.requestId))
    .select('u.id')
    .where('ap.status', '=', 'verified')
    .where('ap.available', '=', true)
    .where('u.status', '=', 'active')
    .where('u.deleted_at', 'is', null)
    .where('u.deletion_requested_at', 'is', null)
    .where('u.id', '!=', f.clientId)
    .where(sql<boolean>`ST_DWithin(${effectiveLocation}, r.location, ${f.km * 1000}::float8)`)
    .$if(f.matterType !== 'other', (q) =>
      q.where(sql<boolean>`ap.practice_areas @> array[${f.matterType}]::text[]`),
    )
    .where(notBlockedSql(f.clientId, 'u.id'))
    .where(
      sql<boolean>`not exists (select 1 from consultation_requests c
        where c.client_id = ${f.clientId}::uuid and c.advocate_id = u.id
          and c.status in ('pending', 'proposed', 'accepted'))`,
    )
    .where(
      sql<boolean>`not exists (select 1 from open_request_advocates s
        where s.request_id = r.id and s.advocate_id = u.id)`,
    )
    .orderBy(sql`ST_Distance(${effectiveLocation}, r.location)`)
    .orderBy('u.id')
    .limit(f.limit)
    .execute();
  return rows.map((r) => r.id);
}

export interface DirectoryRow {
  id: string;
  full_name: string | null;
  roll_name: string | null;
  avatar_file_id: string | null;
  languages: string[];
  bio: string | null;
  enrolment_year: number | null;
  practice_areas: string[];
  primary_court_id: string | null;
  chamber_area: string | null;
  chamber_city: string | null;
  bar_association: string | null;
  available: boolean;
  stats_sos_responded: number;
  bucket: number | null;
}

/** Verified, active, not deleted, not blocked either way, not the caller. */
function directory(db: Executor, me: string, from: LatLng | null) {
  return db
    .selectFrom('advocate_profiles as ap')
    .innerJoin('users as u', 'u.id', 'ap.user_id')
    .leftJoin('advocate_locations as al', 'al.advocate_id', 'ap.user_id')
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
      (from ? bucketOf(pointSql(from)) : sql<number | null>`null::int`).as('bucket'),
    ])
    .where('ap.status', '=', 'verified')
    .where('u.status', '=', 'active')
    .where('u.deleted_at', 'is', null)
    .where('u.deletion_requested_at', 'is', null)
    .where('u.id', '!=', me)
    .where(notBlockedSql(me, 'u.id'));
}

/** Optional filters shared by nearby and search (all combinable). */
export interface DirectoryFilters {
  /** ILIKE pattern on the name. */
  q?: string;
  /** Any of these practice areas. */
  practiceAreas?: string[];
  courtId?: string;
  /** Exact language, case-insensitive. */
  language?: string;
  /** ILIKE pattern on chamber area / city. */
  area?: string;
}

type DirectoryQuery = ReturnType<typeof directory>;

function withFilters(q: DirectoryQuery, f: DirectoryFilters): DirectoryQuery {
  return q
    .$if(f.q !== undefined, (b) =>
      b.where((eb) => eb.or([eb('u.full_name', 'ilike', f.q!), eb('ap.roll_name', 'ilike', f.q!)])),
    )
    .$if(f.practiceAreas !== undefined && f.practiceAreas.length > 0, (b) =>
      b.where(sql<boolean>`ap.practice_areas && ${sql.val(f.practiceAreas!)}::text[]`),
    )
    .$if(f.courtId !== undefined, (b) => b.where('ap.primary_court_id', '=', f.courtId!))
    .$if(f.language !== undefined, (b) =>
      b.where(
        sql<boolean>`exists (select 1 from unnest(u.languages) as l(v) where lower(l.v) = lower(${f.language!}))`,
      ),
    )
    .$if(f.area !== undefined, (b) =>
      b.where((eb) =>
        eb.or([eb('ap.chamber_area', 'ilike', f.area!), eb('ap.chamber_city', 'ilike', f.area!)]),
      ),
    );
}

const nameKey = sql<string>`lower(coalesce(u.full_name, ap.roll_name, ''))`;

async function countOf(db: Executor, base: DirectoryQuery) {
  const row = await db
    .selectFrom(base.limit(NEARBY.totalCap).as('t'))
    .select(sql<string>`count(*)`.as('n'))
    .executeTakeFirst();
  return Number(row?.n ?? 0);
}

export interface NearbyFilter extends DirectoryFilters {
  me: string;
  radiusKm: number;
  limit: number;
}

/**
 * GET /v1/advocates/nearby with a point: available advocates within the radius, nearest first
 * (ties by id).
 */
export async function findNearby(
  db: Executor,
  f: NearbyFilter & { from: LatLng; after?: { bucket: number; id: string } },
) {
  const base = withFilters(
    directory(db, f.me, f.from)
      .where('ap.available', '=', true)
      .where(
        sql<boolean>`ST_DWithin(${effectiveLocation}, ${pointSql(f.from)}, ${f.radiusKm * 1000}::float8)`,
      ),
    f,
  );
  const page = db
    .selectFrom(base.as('d'))
    .selectAll()
    .$if(f.after !== undefined, (q) =>
      q.where(sql<boolean>`(d.bucket, d.id) > (${f.after!.bucket}::int, ${f.after!.id}::uuid)`),
    )
    .orderBy('d.bucket')
    .orderBy('d.id')
    .limit(f.limit + 1);
  return {
    rows: (await page.execute()) as DirectoryRow[],
    total: f.after ? null : await countOf(db, base),
  };
}

/**
 * GET /v1/advocates/nearby without a point (area text only): available advocates whose chamber
 * area / city matches, no distance, A → Z by name.
 */
export async function findNearbyByArea(
  db: Executor,
  f: NearbyFilter & { area: string; after?: { name: string; id: string } },
) {
  return byName(db, withFilters(directory(db, f.me, null).where('ap.available', '=', true), f), f);
}

async function byName(
  db: Executor,
  filtered: DirectoryQuery,
  f: { after?: { name: string; id: string }; limit: number },
) {
  const base = filtered.select(nameKey.as('name_key'));
  const page = db
    .selectFrom(base.as('d'))
    .selectAll()
    .$if(f.after !== undefined, (q) =>
      q.where(sql<boolean>`(d.name_key, d.id) > (${f.after!.name}, ${f.after!.id}::uuid)`),
    )
    .orderBy('d.name_key')
    .orderBy('d.id')
    .limit(f.limit + 1);
  return {
    rows: (await page.execute()) as (DirectoryRow & { name_key: string })[],
    total: f.after ? null : await countOf(db, filtered),
  };
}

export interface SearchFilter extends DirectoryFilters {
  me: string;
  from: LatLng | null;
  available?: boolean;
  after?: { name: string; id: string };
  limit: number;
}

/** GET /v1/advocates/search: every verified advocate (available or not), by name. */
export async function search(db: Executor, f: SearchFilter) {
  const filtered = withFilters(directory(db, f.me, f.from), f).$if(f.available !== undefined, (q) =>
    q.where('ap.available', '=', f.available!),
  );
  return byName(db, filtered, f);
}

/** GET /v1/advocates/:id: one listed advocate, or undefined (→ 404). */
export async function findListed(db: Executor, me: string, id: string, from: LatLng | null) {
  return (await directory(db, me, from).where('u.id', '=', id).executeTakeFirst()) as
    DirectoryRow | undefined;
}

/**
 * SOS wave candidates (Module 11): verified, active, available advocates with a FRESH live
 * location (never the chamber point), accurate enough, within `bandKm` AND their own SOS radius,
 * not blocked either way with the requester. Exact distance, server-side only.
 */
export async function findSosCandidates(
  db: Executor,
  f: { requester: string; at: LatLng; bandKm: number; exclude: string[]; limit: number },
) {
  const at = pointSql(f.at);
  // An advocate with their own open SOS gets no alerts (plans/11a-advocate-sos.md).
  const noOwnOpenSos = sql<boolean>`not exists (select 1 from sos_incidents own
    where own.raised_by = u.id and own.status in ('countdown', 'active', 'responding'))`;
  return db
    .selectFrom('advocate_profiles as ap')
    .innerJoin('users as u', 'u.id', 'ap.user_id')
    .innerJoin('advocate_locations as al', 'al.advocate_id', 'ap.user_id')
    .select(['u.id', sql<number>`ST_Distance(al.location, ${at})`.as('distance_m')])
    .where('ap.status', '=', 'verified')
    .where('ap.available', '=', true)
    .where('ap.location_sharing', '=', true)
    .where('u.status', '=', 'active')
    .where('u.deleted_at', 'is', null)
    .where('u.deletion_requested_at', 'is', null)
    .where('u.id', '!=', f.requester)
    .$if(f.exclude.length > 0, (q) => q.where('u.id', 'not in', f.exclude))
    .where('al.updated_at', '>', freshCutoff())
    .where((eb) =>
      eb.or([eb('al.accuracy_m', 'is', null), eb('al.accuracy_m', '<=', NEARBY.sosMaxAccuracyM)]),
    )
    .where(sql<boolean>`ST_DWithin(al.location, ${at}, ${f.bandKm * 1000}::float8)`)
    .where(sql<boolean>`ST_DWithin(al.location, ${at}, ap.sos_radius_km * 1000.0)`)
    .where(notBlockedSql(f.requester, 'u.id'))
    .where(noOwnOpenSos)
    .orderBy('distance_m')
    .limit(f.limit)
    .execute();
}

/**
 * Module 18a: does the advocate (aliases `ap`, `al`) match a proxy request's court (alias `c`,
 * request alias `r`)? Primary court = that court, OR their point within `km` of the court, OR the
 * same district when the court has no point.
 */
export function proxyMatchSql(km: number): RawBuilder<boolean> {
  return sql<boolean>`(ap.primary_court_id = r.court_id
    or (c.location is not null and ST_DWithin(${effectiveLocation}, c.location, ${km * 1000}::float8))
    or (c.location is null and c.district is not null and c.district =
        (select pc.district from courts pc where pc.id = ap.primary_court_id)))`;
}

/** Whole km from the advocate's point to the court (null if either is unknown). */
export const proxyDistanceSql = sql<number | null>`case
  when c.location is null or ${effectiveLocation} is null then null
  else round(ST_Distance(${effectiveLocation}, c.location) / 1000)::int end`;

/**
 * Module 18a push: verified, available advocates matching a proxy request's court, not the
 * requester, not blocked either way (nor of the other test/real world); primary-court matches
 * first, then nearest.
 */
export async function findProxyCandidates(
  db: Executor,
  f: { requestId: string; requester: string; km: number; limit: number },
): Promise<string[]> {
  const rows = await db
    .selectFrom('advocate_profiles as ap')
    .innerJoin('users as u', 'u.id', 'ap.user_id')
    .leftJoin('advocate_locations as al', 'al.advocate_id', 'ap.user_id')
    .innerJoin('proxy_requests as r', (j) => j.on('r.id', '=', f.requestId))
    .innerJoin('courts as c', 'c.id', 'r.court_id')
    .select('u.id')
    .where('ap.status', '=', 'verified')
    .where('ap.available', '=', true)
    .where('u.status', '=', 'active')
    .where('u.deleted_at', 'is', null)
    .where('u.deletion_requested_at', 'is', null)
    .where('u.id', '!=', f.requester)
    .where(notBlockedSql(f.requester, 'u.id'))
    .where(proxyMatchSql(f.km))
    .orderBy(
      sql`case when ap.primary_court_id = r.court_id then 0
        else coalesce(ST_Distance(${effectiveLocation}, c.location), 1e12) end`,
    )
    .orderBy('u.id')
    .limit(f.limit)
    .execute();
  return rows.map((r) => r.id);
}
