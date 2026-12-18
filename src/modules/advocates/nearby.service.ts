import { db } from '../../db/kysely.js';
import { NEARBY } from '../../config/nearby.js';
import type { PracticeArea } from '../../config/practice-areas.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { containsPattern } from '../../lib/search.js';
import type { LatLng } from '../../lib/geo.js';
import { AppError } from '../../lib/errors.js';
import { findCourtItemRows } from '../courts/courts.repo.js';
import { toCourtItem } from '../courts/courts.service.js';
import { hasSharedResume } from '../careers/careers.resume.js';
import { avatarUrlFor } from '../files/files.service.js';
import { yearsAtBar } from './advocates.service.js';
import * as repo from './locations.repo.js';
import type {
  AdvocateCard,
  NearbyQuery,
  ProfileQuery,
  PublicProfile,
  SearchQuery,
  PutAvailabilityBody,
  PutLocationBody,
} from './nearby.schemas.js';
import { countSosResponded } from './sos-stats.js';

const freshUntil = (updatedAt: Date | null) =>
  updatedAt ? new Date(updatedAt.getTime() + NEARBY.liveFreshMinutes * 60_000).toISOString() : null;

/** Fresh-until only while it is still in the future. */
const liveFreshUntil = (updatedAt: Date | null) => {
  const until = freshUntil(updatedAt);
  return until && Date.parse(until) > Date.now() ? until : null;
};

// ---------------------------------------------------------------------------
// Own location + availability
// ---------------------------------------------------------------------------

/** PUT /v1/advocates/me/location. Not stored (not an error) while location sharing is off. */
export async function putLocation(userId: string, body: PutLocationBody) {
  const profile = await db
    .selectFrom('advocate_profiles')
    .select('location_sharing')
    .where('user_id', '=', userId)
    .executeTakeFirst();
  if (!profile) throw AppError.notFound('Advocate profile not found.');
  if (!profile.location_sharing) return { stored: false, freshUntil: null };

  // Freshness counts from when the server got the point (the updated_at trigger sets it on every
  // update); recordedAt is accepted for the app's convenience but not trusted.
  const at = new Date();
  await repo.upsertLiveLocation(db, userId, {
    lat: body.lat,
    lng: body.lng,
    accuracyM: body.accuracyM ?? null,
    at,
  });
  return { stored: true, freshUntil: freshUntil(at) };
}

export async function getAvailability(userId: string) {
  const row = await db
    .selectFrom('advocate_profiles')
    .select(['available', 'sos_radius_km', 'location_sharing'])
    .where('user_id', '=', userId)
    .executeTakeFirst();
  if (!row) throw AppError.notFound('Advocate profile not found.');
  return {
    available: row.available,
    sosRadiusKm: row.sos_radius_km,
    locationSharing: row.location_sharing,
    liveLocationFreshUntil: row.location_sharing
      ? liveFreshUntil(await repo.liveLocationUpdatedAt(db, userId))
      : null,
  };
}

/**
 * PUT /v1/advocates/me/availability. ONE "available" toggle: it also drives SOS alerts
 * (sos_responder is kept equal to it). Sharing off deletes the live location at once.
 */
export async function putAvailability(userId: string, body: PutAvailabilityBody) {
  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable('advocate_profiles')
      .set({
        ...(body.available !== undefined && {
          available: body.available,
          sos_responder: body.available,
        }),
        ...(body.sosRadiusKm !== undefined && { sos_radius_km: body.sosRadiusKm }),
        ...(body.locationSharing !== undefined && { location_sharing: body.locationSharing }),
        updated_at: new Date(),
      })
      .where('user_id', '=', userId)
      .execute();
    if (body.locationSharing === false) await repo.deleteLiveLocation(trx, userId);
  });
  return getAvailability(userId);
}

// ---------------------------------------------------------------------------
// Directory
// ---------------------------------------------------------------------------

export async function toCards(rows: repo.DirectoryRow[]): Promise<AdvocateCard[]> {
  const courtIds = [...new Set(rows.map((r) => r.primary_court_id).filter((id) => id !== null))];
  const courts = new Map(
    (await findCourtItemRows(db, courtIds)).map((c) => [c.id, toCourtItem(c)]),
  );
  return Promise.all(
    rows.map(async (r) => {
      const court = r.primary_court_id ? (courts.get(r.primary_court_id) ?? null) : null;
      return {
        id: r.id,
        name: r.full_name ?? r.roll_name,
        photoUrl: await avatarUrlFor(r.avatar_file_id),
        verified: true as const,
        yearsAtBar: yearsAtBar(r.enrolment_year),
        practiceAreas: r.practice_areas as PracticeArea[],
        primaryCourt: court,
        area: r.chamber_area ?? r.chamber_city ?? court?.city ?? court?.district ?? null,
        available: r.available,
        distanceKm: r.bucket === null ? null : r.bucket * NEARBY.roundStepKm,
      };
    }),
  );
}

const isBucket = (v: string | null) => v !== null && /^[1-9]\d{0,5}$/.test(v);
const isName = (v: string | null) => v !== null && v.length <= 300;

const filtersOf = (q: {
  q?: string;
  practiceArea?: string[];
  courtId?: string;
  language?: string;
  area?: string;
}): repo.DirectoryFilters => ({
  q: q.q ? containsPattern(q.q) : undefined,
  practiceAreas: q.practiceArea,
  courtId: q.courtId,
  language: q.language,
  area: q.area ? containsPattern(q.area) : undefined,
});

type Page<R> = { rows: R[]; total: number | null };

async function toPage<R extends repo.DirectoryRow>(
  { rows, total }: Page<R>,
  limit: number,
  cursorOf: (r: R) => string[],
) {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: await toCards(page),
    nextCursor: rows.length > limit && last ? encodeCursor(cursorOf(last)) : null,
    total,
  };
}

/**
 * GET /v1/advocates/nearby: available + verified advocates. With lat/lng (GPS or a picked place):
 * within radiusKm, nearest first. With only `area`: chamber area / city match, A → Z, no distance.
 */
export async function nearby(me: string, q: NearbyQuery) {
  const base = { me, radiusKm: q.radiusKm, limit: q.limit, ...filtersOf(q) };
  if (q.lat !== undefined && q.lng !== undefined) {
    const after = q.cursor ? decodeCursor(q.cursor, [isBucket, isUuidValue]) : undefined;
    const res = await repo.findNearby(db, {
      ...base,
      from: { lat: q.lat, lng: q.lng },
      after: after ? { bucket: Number(after[0]), id: after[1]! } : undefined,
    });
    return toPage(res, q.limit, (r) => [String(r.bucket), r.id]);
  }
  const after = q.cursor ? decodeCursor(q.cursor, [isName, isUuidValue]) : undefined;
  const res = await repo.findNearbyByArea(db, {
    ...base,
    area: base.area!,
    after: after ? { name: after[0]!, id: after[1]! } : undefined,
  });
  return toPage(res, q.limit, (r) => [r.name_key, r.id]);
}

/** GET /v1/advocates/search: all verified advocates (available or not), A → Z by name. */
export async function search(me: string, q: SearchQuery) {
  const after = q.cursor ? decodeCursor(q.cursor, [isName, isUuidValue]) : undefined;
  const from: LatLng | null =
    q.lat !== undefined && q.lng !== undefined ? { lat: q.lat, lng: q.lng } : null;
  const res = await repo.search(db, {
    me,
    from,
    ...filtersOf(q),
    available: q.available,
    after: after ? { name: after[0]!, id: after[1]! } : undefined,
    limit: q.limit,
  });
  return toPage(res, q.limit, (r) => [r.name_key, r.id]);
}

async function careersBadge(id: string) {
  const row = await db
    .selectFrom('advocate_profiles')
    .select('open_to_work')
    .where('user_id', '=', id)
    .executeTakeFirst();
  const openToWork = row?.open_to_work ?? false;
  return { openToWork, hasResume: await hasSharedResume(id) };
}

/** GET /v1/advocates/:id: 404 unless the advocate is listed for this caller. */
export async function publicProfile(
  me: string,
  id: string,
  q: ProfileQuery,
  viewer: { verifiedAdvocate: boolean } = { verifiedAdvocate: false },
): Promise<PublicProfile> {
  const from = q.lat !== undefined && q.lng !== undefined ? { lat: q.lat, lng: q.lng } : null;
  const row = await repo.findListed(db, me, id, from);
  if (!row) throw AppError.notFound('Advocate not found.');
  const [card] = await toCards([row]);
  const responded = await countSosResponded(db, [row.id]);
  return {
    ...card!,
    bio: row.bio,
    languages: row.languages,
    barAssociation: row.bar_association,
    stats: { sosResponded: responded.get(row.id) ?? 0 },
    ...(viewer.verifiedAdvocate && (await careersBadge(row.id))),
  };
}
