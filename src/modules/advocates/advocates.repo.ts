import type { Executor } from '../auth/auth.repo.js';

/** The caller's advocate profile + account languages + primary court (any court status). */
export async function loadOwnProfile(db: Executor, userId: string) {
  return db
    .selectFrom('advocate_profiles as a')
    .innerJoin('users as u', 'u.id', 'a.user_id')
    .leftJoin('courts as c', 'c.id', 'a.primary_court_id')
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
      'u.languages',
      'c.name as court_name',
      'c.kind as court_kind',
      'c.district as court_district',
      'c.state as court_state',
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
  },
): Promise<void> {
  if (Object.keys(set).length === 0) return;
  await db
    .updateTable('advocate_profiles')
    .set({ ...set, updated_at: new Date() })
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
