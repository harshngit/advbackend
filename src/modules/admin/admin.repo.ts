import { sql } from 'kysely';
import type { Executor } from '../auth/auth.repo.js';

/** The review queue: submitted / in_review, oldest first, keyset on (submitted_at, id). */
export async function listQueue(
  db: Executor,
  f: {
    statuses: string[];
    council?: string;
    state?: string;
    district?: string;
    after?: { submittedAt: string; id: string };
    limit: number;
  },
) {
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
      sql<string>`to_char(s.submitted_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
        'cursor_at',
      ),
    )
    .where('s.status', 'in', f.statuses)
    .where('s.submitted_at', 'is not', null);
  if (f.council) q = q.where(sql<string>`s.details->>'stateBarCouncil'`, '=', f.council);
  if (f.state) q = q.where(sql<string>`lower(c.state)`, '=', f.state.toLowerCase());
  if (f.district) q = q.where(sql<string>`lower(c.district)`, '=', f.district.toLowerCase());
  if (f.after) {
    q = q.where(
      sql<boolean>`(s.submitted_at, s.id) > (${f.after.submittedAt}::timestamptz, ${f.after.id}::uuid)`,
    );
  }
  return q
    .orderBy('s.submitted_at', 'asc')
    .orderBy('s.id', 'asc')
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

export async function findCourt(db: Executor, id: string) {
  return db
    .selectFrom('courts')
    .select(['id', 'name', 'kind', 'district', 'state'])
    .where('id', '=', id)
    .executeTakeFirst();
}
