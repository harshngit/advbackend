import { sql } from 'kysely';
import { pointSql, type LatLng } from '../../lib/geo.js';
import type { Executor } from '../auth/auth.repo.js';

/** The caller's advocate profile + account languages (the court item comes from the courts module). */
export async function loadOwnProfile(db: Executor, userId: string) {
  return db
    .selectFrom('advocate_profiles as a')
    .innerJoin('users as u', 'u.id', 'a.user_id')
    .select([
      'a.status',
      'a.roll_name',
      'a.state_bar_council',
      'a.enrolment_no',
      'a.enrolment_year',
      'a.bar_association',
      'a.primary_court_id',
      'a.chamber_address',
      'a.practice_areas',
      'a.bio',
      'a.available',
      'a.open_to_work',
      'a.chamber_area',
      'a.chamber_city',
      'a.chamber_place_id',
      'a.location_sharing',
      'a.sos_radius_km',
      sql<number | null>`ST_Y(a.chamber_location::geometry)`.as('chamber_lat'),
      sql<number | null>`ST_X(a.chamber_location::geometry)`.as('chamber_lng'),
      'u.languages',
    ])
    .where('a.user_id', '=', userId)
    .executeTakeFirst();
}

/** Locks the profile row for an update; returns the fields the rules depend on. */
export async function lockProfile(db: Executor, userId: string) {
  return db
    .selectFrom('advocate_profiles')
    .select(['status', 'primary_court_id'])
    .where('user_id', '=', userId)
    .forUpdate()
    .executeTakeFirst();
}

export async function updateProfile(
  db: Executor,
  userId: string,
  set: {
    bio?: string | null;
    chamber_address?: string | null;
    practice_areas?: string[];
    open_to_work?: boolean;
    primary_court_id?: string;
    chamber?: (LatLng & { area: string; city: string | null; placeId: string | null }) | null;
  },
): Promise<void> {
  if (Object.keys(set).length === 0) return;
  const { chamber, ...rest } = set;
  await db
    .updateTable('advocate_profiles')
    .set({
      ...rest,
      ...(chamber !== undefined && {
        chamber_location: chamber ? pointSql(chamber) : null,
        chamber_area: chamber?.area ?? null,
        chamber_city: chamber?.city ?? null,
        chamber_place_id: chamber?.placeId ?? null,
      }),
      updated_at: new Date(),
    })
    .where('user_id', '=', userId)
    .execute();
}

export async function updateLanguages(db: Executor, userId: string, languages: string[]) {
  await db
    .updateTable('users')
    .set({ languages, updated_at: new Date() })
    .where('id', '=', userId)
    .execute();
}
