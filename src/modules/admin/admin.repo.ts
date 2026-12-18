import { sql } from 'kysely';
import type { Executor } from '../auth/auth.repo.js';
import { containsPattern } from '../../lib/search.js';

/**
 * Verification list, keyset on (sort time, id):
 *   queue    — submitted_at ascending (oldest first, the review queue);
 *   decided  — reviewed_at descending (newest decision first);
 *   newest   — submitted_at descending.
 */
export type VerificationSort = 'queue' | 'decided' | 'newest';

export async function listQueue(
  db: Executor,
  f: {
    statuses: string[];
    sort: VerificationSort;
    council?: string;
    state?: string;
    district?: string;
    after?: { at: string; id: string };
    limit: number;
  },
) {
  const key = f.sort === 'decided' ? sql`s.reviewed_at` : sql`s.submitted_at`;
  let q = db
    .selectFrom('verification_submissions as s')
    .innerJoin('users as u', 'u.id', 's.advocate_id')
    .leftJoin('advocate_profiles as p', 'p.user_id', 's.advocate_id')
    .leftJoin('courts as c', 'c.id', 'p.primary_court_id')
    .leftJoin('admin_users as r', 'r.id', 's.reviewer_id')
    .select([
      's.id',
      's.advocate_id',
      's.status',
      's.submitted_at',
      's.reviewed_at',
      's.reject_reason',
      's.updated_at',
      's.details',
      's.reviewer_id',
      'r.name as reviewer_name',
      'u.full_name',
      'c.name as court_name',
      'c.state as court_state',
      'c.district as court_district',
    ])
    .select(
      sql<string>`to_char(${key} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
        'cursor_at',
      ),
    )
    .where('s.status', 'in', f.statuses)
    .where('s.submitted_at', 'is not', null);
  if (f.sort === 'decided') q = q.where('s.reviewed_at', 'is not', null);
  if (f.council) q = q.where(sql<string>`s.details->>'stateBarCouncil'`, '=', f.council);
  if (f.state) q = q.where(sql<string>`lower(c.state)`, '=', f.state.toLowerCase());
  if (f.district) q = q.where(sql<string>`lower(c.district)`, '=', f.district.toLowerCase());
  const asc = f.sort === 'queue';
  if (f.after) {
    const cmp = asc ? sql`>` : sql`<`;
    q = q.where(
      sql<boolean>`(${key}, s.id) ${cmp} (${f.after.at}::timestamptz, ${f.after.id}::uuid)`,
    );
  }
  const dir = asc ? 'asc' : 'desc';
  return q
    .orderBy(key, dir)
    .orderBy('s.id', dir)
    .limit(f.limit + 1)
    .execute();
}

/** Account facts an admin needs for a review (never the password hash or tokens). */
export async function findAccount(db: Executor, userId: string) {
  return db
    .selectFrom('users as u')
    .leftJoin('advocate_profiles as p', 'p.user_id', 'u.id')
    .select([
      'u.id',
      'u.full_name',
      'u.email',
      'u.phone_e164',
      'u.role',
      'u.status as account_status',
      'u.created_at',
      'p.status as advocate_status',
      'p.roll_name',
      'p.enrolment_no',
      'p.state_bar_council',
      'p.verified_at',
      'p.suspended_at',
    ])
    .where('u.id', '=', userId)
    .executeTakeFirst();
}

/** Every submission of the advocate except drafts, newest first (the review history). */
export async function listHistory(db: Executor, advocateId: string) {
  return db
    .selectFrom('verification_submissions as s')
    .leftJoin('admin_users as r', 'r.id', 's.reviewer_id')
    .select([
      's.id',
      's.status',
      's.submitted_at',
      's.reviewed_at',
      's.reject_reason',
      's.fields_to_fix',
      's.reviewer_id',
      'r.name as reviewer_name',
    ])
    .where('s.advocate_id', '=', advocateId)
    .where('s.status', '!=', 'draft')
    .orderBy('s.submitted_at', 'desc')
    .execute();
}

/**
 * App users for the admin user list, newest first, keyset on (created_at, id). Never the password
 * hash or tokens. `last_seen_at` = the latest session activity.
 */
export async function listUsers(
  db: Executor,
  f: {
    id?: string;
    role?: string;
    status?: string;
    advocateStatus?: string;
    deletionRequested?: boolean;
    testAccount?: boolean;
    q?: string;
    after?: { at: string; id: string };
    limit: number;
  },
) {
  let q = db
    .selectFrom('users as u')
    .leftJoin('advocate_profiles as p', 'p.user_id', 'u.id')
    .leftJoin('courts as c', 'c.id', 'p.primary_court_id')
    .select([
      'u.id',
      'u.role',
      'u.full_name',
      'u.email',
      'u.phone_e164',
      'u.city',
      'u.status',
      'u.deletion_requested_at',
      'u.deleted_at',
      'u.created_at',
      'u.is_test_account',
      'p.status as advocate_status',
      'p.enrolment_no',
      'p.state_bar_council',
      'p.verified_at',
      'c.id as court_id',
      'c.name as court_name',
    ])
    .select(
      sql<string | null>`(select max(s.last_seen_at) from sessions s where s.user_id = u.id)`.as(
        'last_seen_at',
      ),
    )
    .select(
      sql<string>`to_char(u.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
        'cursor_at',
      ),
    );
  if (f.id) q = q.where('u.id', '=', f.id);
  if (f.role) q = q.where('u.role', '=', f.role);
  if (f.status) q = q.where('u.status', '=', f.status);
  if (f.advocateStatus) q = q.where('p.status', '=', f.advocateStatus);
  if (f.deletionRequested !== undefined) {
    q = q.where('u.deletion_requested_at', f.deletionRequested ? 'is not' : 'is', null);
  }
  if (f.testAccount !== undefined) q = q.where('u.is_test_account', '=', f.testAccount);
  if (f.q) {
    const pattern = containsPattern(f.q);
    const digits = f.q.replace(/\D/g, '');
    q = q.where((eb) =>
      eb.or([
        eb('u.full_name', 'ilike', pattern),
        eb(sql<string>`u.email::text`, 'ilike', pattern),
        ...(digits.length >= 3 ? [eb('u.phone_e164', 'like', `%${digits}%`)] : []),
        eb('p.enrolment_no', 'ilike', pattern),
      ]),
    );
  }
  if (f.after) {
    q = q.where(
      sql<boolean>`(u.created_at, u.id) < (${f.after.at}::timestamptz, ${f.after.id}::uuid)`,
    );
  }
  return q
    .orderBy('u.created_at', 'desc')
    .orderBy('u.id', 'desc')
    .limit(f.limit + 1)
    .execute();
}

/** Locks one app user row for a delete / restore. */
export async function lockUser(db: Executor, id: string) {
  return db
    .selectFrom('users as u')
    .leftJoin('advocate_profiles as p', 'p.user_id', 'u.id')
    .select(['u.id', 'u.role', 'u.status', 'u.deleted_at', 'p.status as advocate_status'])
    .where('u.id', '=', id)
    .modifyEnd(sql`for update of u`)
    .executeTakeFirst();
}

export async function setUserDeleted(db: Executor, id: string, deleted: boolean) {
  await db
    .updateTable('users')
    .set(
      deleted
        ? {
            status: 'deleted',
            deleted_at: new Date(),
            deletion_requested_at: sql`coalesce(deletion_requested_at, now())`,
            updated_at: new Date(),
          }
        : {
            status: 'active',
            deleted_at: null,
            deletion_requested_at: null,
            updated_at: new Date(),
          },
    )
    .where('id', '=', id)
    .execute();
}
