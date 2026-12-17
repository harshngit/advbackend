import { sql } from 'kysely';
import type { PracticeArea } from '../../config/practice-areas.js';
import { db } from '../../db/kysely.js';
import { isBlockedEitherWay } from '../../lib/blocks.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { consume } from '../../lib/rateLimit.js';
import { publish } from '../../realtime/publish.js';
import type { Executor } from '../auth/auth.repo.js';
import { getThread, openDirect } from '../chat/chat.service.js';
import { getCourtItem } from '../courts/courts.service.js';
import { isAttached } from '../files/files.repo.js';
import { assertOwnFile, releaseFile } from '../files/files.service.js';
import { notify } from '../notifications/notify.js';
import { CAREERS } from './careers.config.js';
import * as repo from './careers.repo.js';
import type {
  Applicant,
  ApplicantsQuery,
  ApplyBody,
  MyApplication,
  MyApplicationsQuery,
} from './careers.schemas.js';
import { jobNotFound, toCard, toPerson } from './careers.service.js';

/**
 * Applications (plans/19-careers.md). Only the poster sees an applicant's CV and note, and only
 * while the application is not withdrawn. Moderators have no route to any of this.
 *
 *   submitted → shortlisted → hired;  submitted | shortlisted → rejected (poster)
 *   submitted | shortlisted → withdrawn (applicant: CV and note erased at once);
 *   withdrawn → submitted (applies again while the listing is open)
 */
type Status = Applicant['status'] | 'withdrawn';
const DAY_SEC = 24 * 3600;
const notFound = () => AppError.notFound('Application not found.');
const conflict = (message: string) => AppError.conflict('APPLICATION_STATE_CONFLICT', message);
const iso = (d: Date | string) => new Date(d).toISOString();
const isTime = (v: string | null) => v !== null && !Number.isNaN(Date.parse(v));

// ---------------------------------------------------------------------------------------------
// Erasing CVs
// ---------------------------------------------------------------------------------------------

/**
 * Erases the CV and note of these applications and frees each file nothing else uses (not the
 * saved résumé, not another application). Used on withdraw, delete, retention and account purge.
 */
export async function eraseCvs(trx: Executor, applicationIds: string[]): Promise<number> {
  if (applicationIds.length === 0) return 0;
  const rows = await trx
    .selectFrom('job_applications')
    .select(['id', 'resume_file_id'])
    .where('id', 'in', applicationIds)
    .forUpdate()
    .execute();
  await trx
    .updateTable('job_applications')
    .set({ resume_file_id: null, note: null, cv_purged_at: new Date(), updated_at: new Date() })
    .where('id', 'in', applicationIds)
    .execute();
  for (const fileId of new Set(rows.map((r) => r.resume_file_id))) {
    if (fileId && !(await isAttached(trx, fileId))) await releaseFile(trx, fileId);
  }
  return rows.length;
}

/** Every application of these listings (a deleted listing, or the poster's account purge). */
export async function eraseCvsOfJobs(trx: Executor, jobIds: string[]): Promise<number> {
  if (jobIds.length === 0) return 0;
  const rows = await trx
    .selectFrom('job_applications')
    .select('id')
    .where('job_id', 'in', jobIds)
    .where((eb) => eb.or([eb('resume_file_id', 'is not', null), eb('note', 'is not', null)]))
    .execute();
  return eraseCvs(
    trx,
    rows.map((r) => r.id),
  );
}

/** Account purge of a poster: the applicants' CVs go before the listings cascade away. */
export async function eraseCvsOfPoster(trx: Executor, posterId: string): Promise<number> {
  const jobs = await trx
    .selectFrom('jobs')
    .select('id')
    .where('posted_by', '=', posterId)
    .execute();
  return eraseCvsOfJobs(
    trx,
    jobs.map((j) => j.id),
  );
}

// ---------------------------------------------------------------------------------------------
// Applicant
// ---------------------------------------------------------------------------------------------

const mineQuery = (me: string) =>
  db
    .selectFrom('job_applications as a')
    .innerJoin('jobs as j', 'j.id', 'a.job_id')
    .leftJoin('files as f', 'f.id', 'a.resume_file_id')
    .select(['a.id', 'a.job_id', 'a.status', 'a.note', 'a.created_at', 'a.status_at'])
    .select(['f.id as file_id', 'f.mime', 'f.size_bytes'])
    .select(sql<string>`a.created_at::text`.as('created_text'))
    .where('a.applicant_id', '=', me)
    .where('j.deleted_at', 'is', null);
type MineRow = Awaited<ReturnType<ReturnType<typeof mineQuery>['executeTakeFirstOrThrow']>>;

const cvOf = (r: { file_id: string | null; mime: string | null; size_bytes: unknown }) =>
  r.file_id === null ? null : { id: r.file_id, mime: r.mime!, sizeBytes: Number(r.size_bytes) };

async function toMine(me: string, r: MineRow): Promise<MyApplication> {
  const job = (await repo.findJob(db, me, r.job_id))!;
  return {
    id: r.id,
    status: r.status as Status,
    note: r.note,
    resume: cvOf(r),
    appliedAt: iso(r.created_at),
    statusAt: iso(r.status_at),
    job: await toCard(job, me),
  };
}

async function myApplication(me: string, id: string): Promise<MyApplication> {
  const row = await mineQuery(me).where('a.id', '=', id).executeTakeFirst();
  if (!row) throw notFound();
  return toMine(me, row);
}

/** GET /v1/jobs/applications/mine */
export async function listMyApplications(me: string, q: MyApplicationsQuery) {
  const c = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : undefined;
  const rows = await mineQuery(me)
    .$if(q.status !== undefined, (qb) => qb.where('a.status', '=', q.status!))
    .$if(c !== undefined, (qb) =>
      qb.where(sql<boolean>`(a.created_at, a.id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('a.created_at', 'desc')
    .orderBy('a.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: await Promise.all(page.map((r) => toMine(me, r))),
    nextCursor: rows.length > q.limit && last ? encodeCursor([last.created_text, last.id]) : null,
  };
}

/** The CV to send: the given upload, else the saved résumé. */
async function cvToSend(me: string, fileId: string | undefined): Promise<string> {
  if (fileId) return (await assertOwnFile(me, fileId, 'resume', 'resumeFileId')).id;
  const saved = await db
    .selectFrom('resumes')
    .select('file_id')
    .where('advocate_id', '=', me)
    .executeTakeFirst();
  if (!saved) {
    throw AppError.businessRule('RESUME_REQUIRED', 'Add your résumé or upload one to apply.');
  }
  return saved.file_id;
}

/** POST /v1/jobs/:id/apply */
export async function apply(
  caller: { userId: string; suspended: boolean },
  jobId: string,
  b: ApplyBody,
): Promise<MyApplication> {
  const me = caller.userId;
  if (caller.suspended) {
    throw AppError.forbidden('Your advocate account is suspended.', 'ADVOCATE_SUSPENDED');
  }
  const job = await repo.findJob(db, me, jobId);
  if (!job) throw jobNotFound();
  if (job.posted_by === me) {
    throw AppError.businessRule('CANNOT_APPLY_TO_OWN_JOB', "You can't apply to your own listing.");
  }
  if (!(await repo.isOpen(db, me, jobId))) {
    if (job.my_status === null) throw jobNotFound();
    throw AppError.conflict('JOB_CLOSED', 'This listing is no longer open.');
  }
  if (job.my_status !== null && job.my_status !== 'withdrawn') {
    throw AppError.conflict('ALREADY_APPLIED', 'You already applied to this listing.');
  }
  const fileId = await cvToSend(me, b.resumeFileId);
  const limit = await consume(`job-apply:${me}`, CAREERS.applicationsPerDay, DAY_SEC);
  if (!limit.allowed) {
    throw new AppError(
      429,
      'APPLICATION_LIMIT_REACHED',
      `You can apply to at most ${CAREERS.applicationsPerDay} listings a day.`,
      { details: { limit: CAREERS.applicationsPerDay }, retryAfterSec: limit.retryAfterSec },
    );
  }

  const id = await db.transaction().execute(async (trx) => {
    const locked = await repo.lockJob(trx, jobId);
    if (!locked || locked.status !== 'live') {
      throw AppError.conflict('JOB_CLOSED', 'This listing is no longer open.');
    }
    const now = new Date();
    const sent = { resume_file_id: fileId, note: b.note ?? null, status: 'submitted' };
    const row = await trx
      .insertInto('job_applications')
      .values({ job_id: jobId, applicant_id: me, ...sent })
      .onConflict((oc) =>
        oc
          .columns(['job_id', 'applicant_id'])
          .doUpdateSet({
            ...sent,
            status_at: now,
            cv_purged_at: null,
            created_at: now,
            updated_at: now,
          })
          .where('job_applications.status', '=', 'withdrawn'),
      )
      .returning('id')
      .executeTakeFirst();
    if (!row) throw AppError.conflict('ALREADY_APPLIED', 'You already applied to this listing.');
    return row.id;
  });

  publish(`user:${job.posted_by}`, 'jobs:updated', { jobId });
  // At most one push per listing and hour (spec-v1 §11 "batched hourly").
  await notify('job.application_received', {
    recipients: [job.posted_by],
    data: { jobId },
    dedupeKey: `job.application_received:${jobId}:${new Date().toISOString().slice(0, 13)}`,
  });
  return myApplication(me, id);
}

/** POST /v1/jobs/applications/:id/withdraw: the poster loses the CV and the note at once. */
export async function withdraw(me: string, id: string): Promise<MyApplication> {
  const job = await db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom('job_applications as a')
      .innerJoin('jobs as j', 'j.id', 'a.job_id')
      .select(['a.id', 'a.status', 'a.job_id', 'j.posted_by'])
      .where('a.id', '=', id)
      .where('a.applicant_id', '=', me)
      .where('j.deleted_at', 'is', null)
      .forUpdate('a')
      .executeTakeFirst();
    if (!row) throw notFound();
    if (row.status !== 'submitted' && row.status !== 'shortlisted') {
      throw conflict('This application can no longer be withdrawn.');
    }
    await trx
      .updateTable('job_applications')
      .set({ status: 'withdrawn', status_at: new Date() })
      .where('id', '=', id)
      .execute();
    await eraseCvs(trx, [id]);
    return { posterId: row.posted_by, jobId: row.job_id };
  });
  publish(`user:${job.posterId}`, 'jobs:updated', { jobId: job.jobId });
  return myApplication(me, id);
}

// ---------------------------------------------------------------------------------------------
// Poster
// ---------------------------------------------------------------------------------------------

/** Applications the poster sees: not withdrawn, the applicant active and not blocked either way. */
const applicantsQuery = (poster: string) =>
  db
    .selectFrom('job_applications as a')
    .innerJoin('jobs as j', 'j.id', 'a.job_id')
    .innerJoin('users as u', 'u.id', 'a.applicant_id')
    .innerJoin('advocate_profiles as p', 'p.user_id', 'u.id')
    .leftJoin('files as f', 'f.id', 'a.resume_file_id')
    .select((eb) => [
      'a.id',
      'a.job_id',
      'a.applicant_id',
      'a.status',
      'a.note',
      'a.created_at',
      'a.status_at',
      'f.id as file_id',
      'f.mime',
      'f.size_bytes',
      eb.fn.coalesce('u.full_name', 'p.roll_name').as('name'),
      'u.avatar_file_id',
      'p.status as adv_status',
      'p.enrolment_year',
      'p.practice_areas',
      'p.primary_court_id',
      sql<string>`a.created_at::text`.as('created_text'),
    ])
    .where('j.posted_by', '=', poster)
    .where('j.deleted_at', 'is', null)
    .where(repo.countsForPoster(poster));
type ApplicantRow = Awaited<
  ReturnType<ReturnType<typeof applicantsQuery>['executeTakeFirstOrThrow']>
>;

async function toApplicant(r: ApplicantRow): Promise<Applicant> {
  return {
    id: r.id,
    jobId: r.job_id,
    status: r.status as Applicant['status'],
    note: r.note,
    resume: cvOf(r),
    appliedAt: iso(r.created_at),
    statusAt: iso(r.status_at),
    applicant: {
      ...(await toPerson({
        id: r.applicant_id,
        name: r.name,
        avatar: r.avatar_file_id,
        status: r.adv_status,
        year: r.enrolment_year,
      })),
      practiceAreas: r.practice_areas as PracticeArea[],
      primaryCourt: r.primary_court_id ? await getCourtItem(db, r.primary_court_id) : null,
    },
  };
}

/** GET /v1/jobs/:id/applications (poster), newest first. */
export async function listApplicants(me: string, jobId: string, q: ApplicantsQuery) {
  const job = await repo.findJob(db, me, jobId);
  if (!job || job.posted_by !== me) throw jobNotFound();
  const c = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : undefined;
  const rows = await applicantsQuery(me)
    .where('a.job_id', '=', jobId)
    .$if(q.status !== undefined, (qb) => qb.where('a.status', '=', q.status!))
    .$if(c !== undefined, (qb) =>
      qb.where(sql<boolean>`(a.created_at, a.id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('a.created_at', 'desc')
    .orderBy('a.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: await Promise.all(page.map(toApplicant)),
    nextCursor: rows.length > q.limit && last ? encodeCursor([last.created_text, last.id]) : null,
  };
}

const NEXT: Record<string, readonly string[]> = {
  submitted: ['shortlisted', 'rejected', 'hired'],
  shortlisted: ['rejected', 'hired'],
};

/** POST /v1/jobs/applications/:id/status (poster) */
export async function setStatus(
  me: string,
  id: string,
  status: 'shortlisted' | 'rejected' | 'hired',
): Promise<Applicant> {
  const row = await applicantsQuery(me).where('a.id', '=', id).executeTakeFirst();
  if (!row) throw notFound();
  const changed = await db.transaction().execute(async (trx) => {
    const now = await trx
      .selectFrom('job_applications')
      .select('status')
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!now || now.status === 'withdrawn') throw notFound();
    if (now.status === status) return false;
    if (!NEXT[now.status]?.includes(status)) {
      throw conflict('This application already has a final answer.');
    }
    await trx
      .updateTable('job_applications')
      .set({ status, status_at: new Date(), updated_at: new Date() })
      .where('id', '=', id)
      .execute();
    return true;
  });
  if (changed) {
    const data = { applicationId: id, jobId: row.job_id };
    publish(`user:${row.applicant_id}`, 'application:updated', { ...data, status });
    await notify('job.application_updated', { recipients: [row.applicant_id], data });
  }
  return toApplicant(await applicantsQuery(me).where('a.id', '=', id).executeTakeFirstOrThrow());
}

/**
 * POST /v1/jobs/applications/:id/chat: the poster opens the normal advocate ↔ advocate chat with
 * the applicant, verified or not. Not counted in the 10 new chats a day.
 */
export async function openApplicantChat(me: string, id: string) {
  const row = await applicantsQuery(me).where('a.id', '=', id).executeTakeFirst();
  if (!row || (await isBlockedEitherWay(db, me, row.applicant_id))) throw notFound();
  const { id: threadId, created } = await openDirect(me, row.applicant_id, { limited: false });
  return { thread: await getThread(me, threadId), created };
}

/** For files/access.ts: the poster of a listing with a current application that sent this CV. */
export async function canReadApplicationCv(
  executor: Executor,
  userId: string,
  fileId: string,
): Promise<boolean> {
  const row = await executor
    .selectFrom('job_applications as a')
    .innerJoin('jobs as j', 'j.id', 'a.job_id')
    .innerJoin('users as u', 'u.id', 'a.applicant_id')
    .innerJoin('advocate_profiles as p', 'p.user_id', 'u.id')
    .select('a.id')
    .where('a.resume_file_id', '=', fileId)
    .where('j.posted_by', '=', userId)
    .where('j.deleted_at', 'is', null)
    .where(repo.countsForPoster(userId))
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}
