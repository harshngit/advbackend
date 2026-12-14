import { sql, type Selectable, type Updateable } from 'kysely';
import type { AdvocateProfiles, Json, VerificationSubmissions } from '../../db/types.js';
import type { Executor } from '../auth/auth.repo.js';

export type SubmissionRow = Selectable<VerificationSubmissions>;
export type ProfileRow = Pick<
  Selectable<AdvocateProfiles>,
  'user_id' | 'status' | 'enrolment_no' | 'verified_at' | 'suspended_at'
>;

/** Submission statuses that are still "open" (one per advocate, enforced by a unique index). */
export const OPEN_STATUSES = ['draft', 'submitted', 'in_review'] as const;

/** Profile statuses that hold an enrolment number against other accounts. */
export const HOLDING_STATUSES = ['pending', 'verified', 'suspended'] as const;

/** The advocate profile, locked for the rest of the transaction when `forUpdate`. */
export async function findProfile(
  db: Executor,
  userId: string,
  opts: { forUpdate?: boolean } = {},
): Promise<ProfileRow | undefined> {
  let q = db
    .selectFrom('advocate_profiles')
    .select(['user_id', 'status', 'enrolment_no', 'verified_at', 'suspended_at'])
    .where('user_id', '=', userId);
  if (opts.forUpdate) q = q.forUpdate();
  return q.executeTakeFirst();
}

export async function accountCreatedAt(db: Executor, userId: string): Promise<Date | null> {
  const row = await db
    .selectFrom('users')
    .select('created_at')
    .where('id', '=', userId)
    .executeTakeFirst();
  return row ? new Date(row.created_at) : null;
}

export async function findOpenSubmission(
  db: Executor,
  advocateId: string,
  opts: { forUpdate?: boolean } = {},
): Promise<SubmissionRow | undefined> {
  let q = db
    .selectFrom('verification_submissions')
    .selectAll()
    .where('advocate_id', '=', advocateId)
    .where('status', 'in', [...OPEN_STATUSES]);
  if (opts.forUpdate) q = q.forUpdate();
  return q.executeTakeFirst();
}

/** The newest submission whatever its status (the open one, or the last decision). */
export async function findLatestSubmission(
  db: Executor,
  advocateId: string,
): Promise<SubmissionRow | undefined> {
  return db
    .selectFrom('verification_submissions')
    .selectAll()
    .where('advocate_id', '=', advocateId)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
}

export async function findSubmissionById(
  db: Executor,
  id: string,
  opts: { forUpdate?: boolean } = {},
): Promise<SubmissionRow | undefined> {
  let q = db.selectFrom('verification_submissions').selectAll().where('id', '=', id);
  if (opts.forUpdate) q = q.forUpdate();
  return q.executeTakeFirst();
}

/** A new draft, optionally pre-filled from an earlier (rejected) submission. */
export async function insertDraft(
  db: Executor,
  advocateId: string,
  from?: SubmissionRow,
): Promise<SubmissionRow> {
  return db
    .insertInto('verification_submissions')
    .values({
      advocate_id: advocateId,
      status: 'draft',
      photo_file_id: from?.photo_file_id ?? null,
      certificate_file_id: from?.certificate_file_id ?? null,
      id_front_file_id: from?.id_front_file_id ?? null,
      id_back_file_id: from?.id_back_file_id ?? null,
      details: from?.details ? (JSON.stringify(from.details) as unknown as Json) : null,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function updateSubmission(
  db: Executor,
  id: string,
  patch: Updateable<VerificationSubmissions>,
): Promise<SubmissionRow> {
  return db
    .updateTable('verification_submissions')
    .set({ ...patch, updated_at: new Date() })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function updateProfile(
  db: Executor,
  userId: string,
  patch: Updateable<AdvocateProfiles>,
): Promise<void> {
  await db
    .updateTable('advocate_profiles')
    .set({ ...patch, updated_at: new Date() })
    .where('user_id', '=', userId)
    .execute();
}

/**
 * Is this (normalised) enrolment number taken by someone else: a pending / verified / suspended
 * profile, or another advocate's open submission?
 */
export async function enrolmentNumberHeldByOther(
  db: Executor,
  userId: string,
  enrolmentNo: string,
): Promise<boolean> {
  const { rows } = await sql<{ held: boolean }>`
    select (
         exists (select 1 from advocate_profiles
                 where enrolment_no = ${enrolmentNo} and user_id <> ${userId}::uuid
                   and status in ('pending', 'verified', 'suspended'))
      or exists (select 1 from verification_submissions
                 where details->>'enrolmentNo' = ${enrolmentNo} and advocate_id <> ${userId}::uuid
                   and status in ('draft', 'submitted', 'in_review'))
    ) as held
  `.execute(db);
  return rows[0]?.held ?? false;
}

export async function findActiveCourt(db: Executor, id: string) {
  return db
    .selectFrom('courts')
    .select(['id', 'name'])
    .where('id', '=', id)
    .where('is_active', '=', true)
    .executeTakeFirst();
}

/** Links the typed Bar Association to the directory when the name matches exactly (case-insensitive). */
export async function findBarAssociationId(db: Executor, name: string): Promise<string | null> {
  const rows = await db
    .selectFrom('bar_associations')
    .select('id')
    .where(sql`lower(name)`, '=', name.toLowerCase())
    .limit(2)
    .execute();
  return rows.length === 1 ? (rows[0]?.id ?? null) : null;
}

/** When the advocate's (latest) Digital ID was issued, even if it is revoked now: a timeline fact. */
export async function digitalIdIssuedAt(db: Executor, advocateId: string): Promise<Date | null> {
  const row = await db
    .selectFrom('digital_ids')
    .select('issued_at')
    .where('advocate_id', '=', advocateId)
    .orderBy('issued_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  return row ? new Date(row.issued_at) : null;
}

/** The most recent approved / rejected submission (the last review decision). */
export async function findLatestDecided(db: Executor, advocateId: string) {
  return db
    .selectFrom('verification_submissions')
    .selectAll()
    .where('advocate_id', '=', advocateId)
    .where('status', 'in', ['approved', 'rejected'])
    .orderBy('reviewed_at', 'desc')
    .limit(1)
    .executeTakeFirst();
}

export { insertAudit } from '../audit/audit.repo.js';
