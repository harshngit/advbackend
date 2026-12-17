import { sql } from 'kysely';
import { RETENTION } from '../../config/retention.js';
import { db } from '../../db/kysely.js';
import { eraseCvs, eraseCvsOfJobs } from './careers.applications.js';

/**
 * Job `purge.careers` (plans/19-careers.md):
 *  1. CV + note of applications, 180 days after the listing closed (or was rejected and left);
 *  2. closed listings after 24 months, with their applications;
 *  3. listings deleted by the poster, after 30 days (their CVs went at once).
 */
const before = (interval: string) => sql<Date>`now() - ${interval}::interval`;

const oldCvs = () =>
  db
    .selectFrom('job_applications as a')
    .innerJoin('jobs as j', 'j.id', 'a.job_id')
    .select('a.id')
    .where((eb) => eb.or([eb('a.resume_file_id', 'is not', null), eb('a.note', 'is not', null)]))
    .where((eb) => {
      const cutoff = before(`${RETENTION.applicationCvDays} days`);
      return eb.or([
        eb('j.closed_at', '<', cutoff),
        eb.and([eb('j.status', '=', 'rejected'), eb('j.reviewed_at', '<', cutoff)]),
      ]);
    })
    .orderBy('a.id')
    .limit(5000);

const oldJobs = () =>
  db
    .selectFrom('jobs')
    .select('id')
    .where((eb) =>
      eb.or([
        eb('closed_at', '<', before(`${RETENTION.closedJobsMonths} months`)),
        eb('deleted_at', '<', before(`${RETENTION.deletedJobsDays} days`)),
      ]),
    )
    .limit(1000);

export async function countCareersToPurge() {
  const [cvs, jobs] = await Promise.all([oldCvs().execute(), oldJobs().execute()]);
  return { wouldEraseCvs: cvs.length, wouldDeleteListings: jobs.length };
}

export async function purgeCareers() {
  const cvs = await oldCvs().execute();
  for (const a of cvs) await db.transaction().execute((trx) => eraseCvs(trx, [a.id]));
  const jobs = await oldJobs().execute();
  for (const j of jobs) {
    await db.transaction().execute(async (trx) => {
      await eraseCvsOfJobs(trx, [j.id]);
      await trx.deleteFrom('jobs').where('id', '=', j.id).execute();
    });
  }
  return { erasedCvs: cvs.length, deletedListings: jobs.length };
}
