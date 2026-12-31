import { assertEntitlement } from '../billing/entitlements.js';
import { sql } from 'kysely';
import type { PracticeArea } from '../../config/practice-areas.js';
import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { addCalendarDays, todayIst } from '../../lib/istDate.js';
import { enforce } from '../../lib/rateLimit.js';
import { containsPattern } from '../../lib/search.js';
import { publish } from '../../realtime/publish.js';
import { yearsAtBar } from '../advocates/advocates.service.js';
import type { Executor } from '../auth/auth.repo.js';
import { findActiveCourt, getCourtItem } from '../courts/courts.service.js';
import { avatarUrlFor } from '../files/files.service.js';
import { notifyAdmins } from '../notifications/admin-notify.js';
import { eraseCvsOfJobs } from './careers.applications.js';
import { insertReport } from '../reports/reports.repo.js';
import { CAREERS } from './careers.config.js';
import * as repo from './careers.repo.js';
import type {
  CareerPerson,
  CreateJobBody,
  JobCard,
  JobDetail,
  ListJobsQuery,
  MyJobsQuery,
  ReportJobBody,
  UpdateJobBody,
} from './careers.schemas.js';

/**
 * Careers listings (plans/19-careers.md). Any advocate browses; verified advocates post. A listing
 * goes live as soon as it is posted: there is no admin approval step. Moderators can still take a
 * listing down (reports, POST /v1/admin/careers/jobs/:id/remove).
 *
 *   (post) → live; live → closed (poster | filled | expired | removed); closed → live (reopen, not removed)
 *   pending_review / rejected only exist on listings from before approval was dropped: an edit makes them live.
 */
const DAY = 24 * 3600_000;
export const jobNotFound = () => AppError.notFound('Job listing not found.');
export const jobConflict = (message: string) => AppError.conflict('JOB_STATE_CONFLICT', message);
const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

export async function toPerson(p: {
  id: string;
  name: string | null;
  avatar: string | null;
  status: string;
  year: number | null;
}): Promise<CareerPerson> {
  return {
    id: p.id,
    name: p.name,
    photoUrl: await avatarUrlFor(p.avatar),
    verified: p.status === 'verified',
    yearsAtBar: yearsAtBar(p.year),
  };
}

export async function toCard(r: repo.JobRow, me: string | null): Promise<JobCard> {
  return {
    id: r.id,
    title: r.title,
    orgName: r.org_name,
    kind: r.kind as JobCard['kind'],
    city: r.city,
    location: r.location,
    workMode: r.work_mode as JobCard['workMode'],
    practiceAreas: r.practice_areas as PracticeArea[],
    payText: r.pay_text,
    experienceText: r.experience_text,
    applyBy: r.apply_by as string | null,
    publishedAt: iso(r.published_at),
    status: r.status as JobCard['status'],
    closedReason: r.closed_reason as JobCard['closedReason'],
    isMine: r.posted_by === me,
    myApplicationStatus: r.my_status as JobCard['myApplicationStatus'],
    poster: await toPerson({
      id: r.posted_by,
      name: r.poster_name,
      avatar: r.poster_avatar,
      status: r.poster_status,
      year: r.poster_year,
    }),
  };
}

export async function toDetail(r: repo.JobRow, me: string | null): Promise<JobDetail> {
  const mine = r.posted_by === me;
  return {
    ...(await toCard(r, me)),
    description: r.description,
    court: r.court_id ? await getCourtItem(db, r.court_id) : null,
    createdAt: iso(r.created_at)!,
    rejectReason: mine ? r.reject_reason : null,
    applicantCount: mine ? await repo.countApplicants(db, r.id, r.posted_by) : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Browse
// ---------------------------------------------------------------------------------------------

const isTime = (v: string | null) => v !== null && !Number.isNaN(Date.parse(v));

/** GET /v1/jobs: open listings, latest approval first. */
export async function listJobs(me: string, q: ListJobsQuery) {
  const c = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : undefined;
  const like = q.q ? containsPattern(q.q) : undefined;
  const rows = await repo
    .jobsQuery(db, me)
    .where(repo.openTo(me))
    .$if(q.kind !== undefined, (qb) => qb.where('j.kind', '=', q.kind!))
    .$if(q.workMode !== undefined, (qb) => qb.where('j.work_mode', '=', q.workMode!))
    .$if(q.courtId !== undefined, (qb) => qb.where('j.court_id', '=', q.courtId!))
    .$if(q.city !== undefined, (qb) => qb.where('j.city', 'ilike', containsPattern(q.city!)))
    .$if(q.practiceArea !== undefined, (qb) =>
      qb.where(sql<boolean>`j.practice_areas && ${sql.val(q.practiceArea!)}::text[]`),
    )
    .$if(like !== undefined, (qb) =>
      qb.where((eb) =>
        eb.or([
          eb('j.title', 'ilike', like!),
          eb('j.org_name', 'ilike', like!),
          eb('j.city', 'ilike', like!),
        ]),
      ),
    )
    .$if(c !== undefined, (qb) =>
      qb.where(sql<boolean>`(j.published_at, j.id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('j.published_at', 'desc')
    .orderBy('j.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: await Promise.all(page.map((r) => toCard(r, me))),
    nextCursor: rows.length > q.limit && last ? encodeCursor([last.published_text, last.id]) : null,
  };
}

/** GET /v1/jobs/mine: everything I posted, newest first. */
export async function listMine(me: string, q: MyJobsQuery) {
  const c = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : undefined;
  const rows = await repo
    .jobsQuery(db, me)
    .where('j.posted_by', '=', me)
    .where('j.deleted_at', 'is', null)
    .$if(q.status !== undefined, (qb) => qb.where('j.status', '=', q.status!))
    .$if(c !== undefined, (qb) =>
      qb.where(sql<boolean>`(j.created_at, j.id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('j.created_at', 'desc')
    .orderBy('j.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: await Promise.all(page.map((r) => toDetail(r, me))),
    nextCursor: rows.length > q.limit && last ? encodeCursor([last.created_text, last.id]) : null,
  };
}

/** GET /v1/jobs/:id: open ones, my own in any state, and ones I applied to. */
export async function getJob(me: string, id: string): Promise<JobDetail> {
  const row = await repo.findJob(db, me, id);
  if (!row) throw jobNotFound();
  if (row.posted_by !== me && row.my_status === null && !(await repo.isOpen(db, me, id))) {
    throw jobNotFound();
  }
  return toDetail(row, me);
}

// ---------------------------------------------------------------------------------------------
// Post, edit, close
// ---------------------------------------------------------------------------------------------

const limitReached = (message: string, limit: number) =>
  new AppError(429, 'JOB_LIMIT_REACHED', message, { details: { limit } });

async function lockPoster(trx: Executor, me: string) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`jobs:${me}`}, 0))`.execute(trx);
}

async function assertRoom(trx: Executor, me: string): Promise<void> {
  const row = await trx
    .selectFrom('jobs')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('posted_by', '=', me)
    .where('status', 'in', ['pending_review', 'live'])
    .where('deleted_at', 'is', null)
    .executeTakeFirstOrThrow();
  if (Number(row.n) >= CAREERS.maxOpenListings) {
    throw limitReached(
      `You can have at most ${CAREERS.maxOpenListings} listings open or in review.`,
      CAREERS.maxOpenListings,
    );
  }
}

async function assertCourt(trx: Executor, courtId: string | null | undefined) {
  if (courtId && !(await findActiveCourt(trx, courtId))) {
    throw AppError.businessRule('COURT_NOT_FOUND', 'Pick a court from the list.');
  }
}

/** The columns that put a listing live now. Without a last date it stays open for 30 days. */
function goLive(applyBy: string | null | undefined) {
  return {
    status: 'live' as const,
    published_at: new Date(),
    reject_reason: null,
    apply_by: applyBy ?? addCalendarDays(todayIst(), CAREERS.defaultOpenDays),
  };
}

/** POST /v1/jobs (verified): live at once. */
export async function createJob(me: string, b: CreateJobBody): Promise<JobDetail> {
  const id = await db.transaction().execute(async (trx) => {
    await lockPoster(trx, me);
    await assertRoom(trx, me);
    const today = await trx
      .selectFrom('jobs')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('posted_by', '=', me)
      .where('created_at', '>', new Date(Date.now() - DAY))
      .executeTakeFirstOrThrow();
    if (Number(today.n) >= CAREERS.newListingsPerDay) {
      throw limitReached(
        `You can post at most ${CAREERS.newListingsPerDay} listings a day.`,
        CAREERS.newListingsPerDay,
      );
    }
    await assertEntitlement(trx, me, 'jobPostsPerMonth');
    await assertCourt(trx, b.courtId);
    const row = await trx
      .insertInto('jobs')
      .values({ posted_by: me, ...columns(b), ...goLive(b.applyBy) } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  return getJob(me, id);
}

/** Body fields → columns; only the ones that were sent. */
function columns(b: UpdateJobBody) {
  const all = {
    title: b.title,
    org_name: b.orgName,
    kind: b.kind,
    description: b.description,
    practice_areas: b.practiceAreas,
    pay_text: b.payText,
    experience_text: b.experienceText,
    location: b.location,
    city: b.city,
    court_id: b.courtId,
    work_mode: b.workMode,
    apply_by: b.applyBy,
  };
  return Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined)) as Partial<
    typeof all
  >;
}

async function ownJob(trx: Executor, me: string, id: string) {
  const job = await repo.lockJob(trx, id);
  if (!job || job.posted_by !== me) throw jobNotFound();
  return job;
}

/**
 * PATCH /v1/jobs/:id (verified). A live listing stays live. An old pending or rejected one (from
 * before approval was dropped) goes live with the edit.
 */
export async function updateJob(me: string, id: string, b: UpdateJobBody): Promise<JobDetail> {
  await db.transaction().execute(async (trx) => {
    const job = await ownJob(trx, me, id);
    if (job.status === 'closed') {
      throw jobConflict('This listing is closed. Reopen it first.');
    }
    await assertCourt(trx, b.courtId);
    const set = columns(b);
    const before = job as unknown as Record<string, unknown>;
    const changed = Object.entries(set).filter(
      ([k, v]) => JSON.stringify(before[k] ?? null) !== JSON.stringify(v ?? null),
    );
    if (changed.length === 0) return;
    const goesLive = job.status !== 'live';
    // A rejected one did not count towards the open-listing limit; a pending one already did.
    if (job.status === 'rejected') await assertRoom(trx, me);
    const applyBy = (set.apply_by ?? job.apply_by) as string | null;
    await trx
      .updateTable('jobs')
      .set({
        ...(Object.fromEntries(changed) as object),
        ...(goesLive && goLive(applyBy && applyBy >= todayIst() ? applyBy : null)),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
  });
  return getJob(me, id);
}

/** POST /v1/jobs/:id/close */
export async function closeJob(me: string, id: string, reason: 'poster' | 'filled') {
  await db.transaction().execute(async (trx) => {
    const job = await ownJob(trx, me, id);
    if (job.status !== 'live') throw jobConflict('Only a live listing can be closed.');
    await trx
      .updateTable('jobs')
      .set({
        status: 'closed',
        closed_at: new Date(),
        closed_reason: reason,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
  });
  return getJob(me, id);
}

/** POST /v1/jobs/:id/reopen (verified): live again at once; not for a listing a moderator removed. */
export async function reopenJob(me: string, id: string, applyBy: string | null | undefined) {
  await db.transaction().execute(async (trx) => {
    await lockPoster(trx, me);
    const job = await ownJob(trx, me, id);
    if (job.status !== 'closed') throw jobConflict('This listing is not closed.');
    if (job.closed_reason === 'removed') {
      throw jobConflict('A moderator removed this listing. It can’t be reopened.');
    }
    await assertRoom(trx, me);
    await trx
      .updateTable('jobs')
      .set({
        ...goLive(applyBy),
        closed_at: null,
        closed_reason: null,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
  });
  return getJob(me, id);
}

/** DELETE /v1/jobs/:id: hidden at once, the CVs erased at once; the rows go with purge.careers. */
export async function deleteJob(me: string, id: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await ownJob(trx, me, id);
    await eraseCvsOfJobs(trx, [id]);
    await trx
      .updateTable('jobs')
      .set({ deleted_at: new Date(), updated_at: new Date() })
      .where('id', '=', id)
      .execute();
  });
}

/** POST /v1/jobs/:id/report: one per person and listing. */
export async function reportJob(me: string, id: string, b: ReportJobBody) {
  const job = await getJob(me, id);
  if (job.isMine) {
    throw AppError.businessRule('CANNOT_REPORT_OWN', "You can't report your own listing.");
  }
  await enforce(
    `job-report:${me}`,
    CAREERS.reportsPerDay,
    24 * 3600,
    'Too many reports today. Please try again tomorrow.',
  );
  const out = await insertReport(db, {
    reporterId: me,
    targetType: 'job',
    targetId: id,
    reason: b.reason,
    note: b.note ?? null,
  });
  if (out.created) {
    await notifyAdmins('job.reported', {
      data: { reportId: out.id, jobId: id },
      dedupeKey: `job.reported:${out.id}`,
    });
  }
  return { reportId: out.id, created: out.created };
}

// ---------------------------------------------------------------------------------------------
// Expiry (job `jobs.expire`)
// ---------------------------------------------------------------------------------------------

/** Closes live listings whose last date to apply has passed (India time). */
export async function expireJobs(): Promise<{ expired: number }> {
  const rows = await db
    .updateTable('jobs')
    .set({
      status: 'closed',
      closed_at: new Date(),
      closed_reason: 'expired',
      updated_at: new Date(),
    })
    .where('status', '=', 'live')
    .where(sql<boolean>`apply_by < ${todayIst()}::date`)
    .returning(['id', 'posted_by'])
    .execute();
  for (const r of rows) publish(`user:${r.posted_by}`, 'jobs:updated', { jobId: r.id });
  return { expired: rows.length };
}
