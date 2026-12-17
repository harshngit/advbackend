import { sql } from 'kysely';
import { notBlockedSql } from '../../lib/blocks.js';
import { todayIst } from '../../lib/istDate.js';
import type { Executor } from '../auth/auth.repo.js';

/** A listing with its poster and the caller's own application. */
export const jobsQuery = (db: Executor, me: string | null) =>
  db
    .selectFrom('jobs as j')
    .innerJoin('users as u', 'u.id', 'j.posted_by')
    .innerJoin('advocate_profiles as p', 'p.user_id', 'u.id')
    .leftJoin('job_applications as a', (join) =>
      join.onRef('a.job_id', '=', 'j.id').on('a.applicant_id', '=', me),
    )
    .selectAll('j')
    .select((eb) => [
      eb.fn.coalesce('u.full_name', 'p.roll_name').as('poster_name'),
      'u.avatar_file_id as poster_avatar',
      'p.status as poster_status',
      'p.enrolment_year as poster_year',
      'a.status as my_status',
      sql<string>`j.published_at::text`.as('published_text'),
      sql<string>`j.created_at::text`.as('created_text'),
    ]);
export type JobRow = Awaited<ReturnType<ReturnType<typeof jobsQuery>['executeTakeFirstOrThrow']>>;

/**
 * Open for everyone: live, not past the last date, the poster verified, active and not blocked
 * either way. (A listing past its date is closed by the hourly job; it is hidden at once.)
 */
export const openTo = (me: string) => sql<boolean>`(
  j.status = 'live' and j.deleted_at is null
  and (j.apply_by is null or j.apply_by >= ${todayIst()}::date)
  and u.status = 'active' and u.deleted_at is null and u.deletion_requested_at is null
  and p.status = 'verified' and ${notBlockedSql(me, 'j.posted_by')})`;

export async function findJob(db: Executor, me: string | null, id: string) {
  return jobsQuery(db, me)
    .where('j.id', '=', id)
    .where('j.deleted_at', 'is', null)
    .executeTakeFirst();
}

/** Is it open for this caller right now (list, apply, report)? */
export async function isOpen(db: Executor, me: string, id: string): Promise<boolean> {
  const row = await jobsQuery(db, me).where('j.id', '=', id).where(openTo(me)).executeTakeFirst();
  return row !== undefined;
}

export async function lockJob(db: Executor, id: string) {
  return db
    .selectFrom('jobs')
    .selectAll()
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .forUpdate()
    .executeTakeFirst();
}

/**
 * An application the poster may see: not withdrawn, the applicant's account active and not
 * suspended, not blocked either way. Expects job_applications `a`, users `u`, advocate_profiles `p`.
 */
export const countsForPoster = (poster: string) => sql<boolean>`(
  a.status <> 'withdrawn' and u.status = 'active' and u.deleted_at is null
  and u.deletion_requested_at is null and p.status <> 'suspended'
  and ${notBlockedSql(poster, 'a.applicant_id')})`;

export async function countApplicants(db: Executor, jobId: string, poster: string) {
  const row = await db
    .selectFrom('job_applications as a')
    .innerJoin('users as u', 'u.id', 'a.applicant_id')
    .innerJoin('advocate_profiles as p', 'p.user_id', 'u.id')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('a.job_id', '=', jobId)
    .where(countsForPoster(poster))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}
