import { sql } from 'kysely';
import { SOS } from '../../config/sos.js';
import { db } from '../../db/kysely.js';
import type { Executor } from '../auth/auth.repo.js';

/**
 * SOS retention (spec-v1 §12; 16 Dec decision):
 *  - account purge: before the user row goes (which cascades the incidents with names, note,
 *    chat, location trail, responders, calls), each incident they RAISED is copied into
 *    `sos_incident_summaries`: times, category, outcome, counts, call totals and a coarse area.
 *    No user id, name, phone, note, chat or coordinates. Kept 7 years.
 *  - location points: 90 days.
 */

/** Writes the anonymous summaries for every incident raised by `userId`. Returns how many. */
export async function summarizeIncidentsOf(trx: Executor, userId: string): Promise<number> {
  const res = await sql`
    INSERT INTO sos_incident_summaries (
      incident_code, category, raised_role, final_status, resolution, raised_at, activated_at,
      first_accept_at, first_reach_at, ended_at, max_band_km, responders_notified,
      responders_accepted, responders_reached, calls_count, calls_answered, calls_total_sec, area,
      false_alert, keep_until)
    SELECT i.code, i.category, i.raised_role, i.status, i.resolution, i.created_at, i.activated_at,
           i.first_accept_at, i.first_reach_at, coalesce(i.resolved_at, i.cancelled_at),
           greatest(i.current_band_km, (SELECT max(band_km) FROM sos_responders r WHERE r.incident_id = i.id)),
           (SELECT count(*) FROM sos_responders r WHERE r.incident_id = i.id),
           (SELECT count(*) FROM sos_responders r WHERE r.incident_id = i.id AND r.accepted_at IS NOT NULL),
           (SELECT count(*) FROM sos_responders r WHERE r.incident_id = i.id AND r.reached_at IS NOT NULL),
           (SELECT count(*) FROM sos_calls c WHERE c.incident_id = i.id),
           (SELECT count(*) FROM sos_calls c WHERE c.incident_id = i.id AND c.answered_at IS NOT NULL),
           coalesce((SELECT sum(extract(epoch FROM (c.ended_at - c.answered_at)))::int
                       FROM sos_calls c WHERE c.incident_id = i.id AND c.answered_at IS NOT NULL
                        AND c.ended_at IS NOT NULL), 0),
           coalesce(
             (SELECT ct.district || ', ' || ct.state FROM courts ct
               WHERE ct.location IS NOT NULL AND ct.district IS NOT NULL
                 AND ST_DWithin(ct.location, i.location, 100000)
               ORDER BY ct.location <-> i.location LIMIT 1),
             'grid ' || round(ST_Y(i.location::geometry)::numeric, 1) || ',' ||
                        round(ST_X(i.location::geometry)::numeric, 1)),
           i.status = 'false_alert',
           i.created_at + make_interval(years => ${SOS.summaryKeepYears})
      FROM sos_incidents i
     WHERE i.raised_by = ${userId}::uuid
    ON CONFLICT (incident_code) DO NOTHING`.execute(trx);
  return Number(res.numAffectedRows ?? 0);
}

/** Daily job: partitions ahead; points older than 90 days; summaries past 7 years. */
export async function runSosRetention(mode: 'report' | 'delete') {
  await sql`SELECT ensure_sos_location_partitions(2)`.execute(db);
  const pointsCutoff = sql<Date>`now() - make_interval(days => ${SOS.locationPointsDays})`;
  if (mode === 'report') {
    const [p, s] = await Promise.all([
      db
        .selectFrom('sos_location_points')
        .select(sql<string>`count(*)`.as('n'))
        .where('recorded_at', '<', pointsCutoff)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('sos_incident_summaries')
        .select(sql<string>`count(*)`.as('n'))
        .where('keep_until', '<', sql<Date>`now()`)
        .executeTakeFirstOrThrow(),
    ]);
    return { wouldDeletePoints: Number(p.n), wouldDeleteSummaries: Number(s.n) };
  }
  const p = await db
    .deleteFrom('sos_location_points')
    .where('recorded_at', '<', pointsCutoff)
    .executeTakeFirst();
  const s = await db
    .deleteFrom('sos_incident_summaries')
    .where('keep_until', '<', sql<Date>`now()`)
    .executeTakeFirst();
  return { deletedPoints: Number(p.numDeletedRows), deletedSummaries: Number(s.numDeletedRows) };
}
