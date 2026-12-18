import { sql } from 'kysely';
import { OPEN_REQUESTS } from '../../config/open-requests.js';
import { RETENTION } from '../../config/retention.js';
import { db } from '../../db/kysely.js';
import { logger } from '../../lib/logger.js';
import { findRequestCandidates } from '../advocates/locations.repo.js';
import { notify } from '../notifications/notify.js';
import { expireRequests } from './open-requests.client.js';
import { runNoReplyRefunds } from './open-requests.refunds.js';

/**
 * Every 5 minutes (src/jobs/runner.ts): expire, refund unanswered accepts, push new requests to
 * advocates nearby.
 */
export async function runOpenRequestsTick() {
  const expired = await expireRequests();
  const refunds = await runNoReplyRefunds();
  const pushes = await pushNearby();
  return { ...expired, ...refunds, ...pushes };
}

/** India time 21:00–08:00: no request pushes (they go out at 08:00 if still open). */
export function quietHours(now = new Date()): boolean {
  const hour = new Date(now.getTime() + 330 * 60_000).getUTCHours();
  return hour >= OPEN_REQUESTS.push.quietFrom || hour < OPEN_REQUESTS.push.quietUntil;
}

/** Pushes already sent to this advocate since `hours` ago. */
async function sentSince(advocateId: string, hours: number): Promise<number> {
  const row = await db
    .selectFrom('notifications')
    .select(sql<string>`count(*)`.as('n'))
    .where('user_id', '=', advocateId)
    .where('type', '=', 'open_request.nearby')
    .where('created_at', '>', sql<Date>`now() - make_interval(hours => ${hours})`)
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

/**
 * `open_request.nearby`, push only, generic text: available verified advocates near the request
 * whose practice areas fit, the nearest first. Per advocate: one per run, one per 2 hours, 3 a day.
 */
export async function pushNearby(now = new Date()): Promise<{ notified: number; pushed: number }> {
  if (quietHours(now)) return { notified: 0, pushed: 0 };
  const { push } = OPEN_REQUESTS;
  const requests = await db
    .selectFrom('open_requests')
    .select(['id', 'client_id', 'matter_type'])
    .where('status', '=', 'open')
    .where('notified_at', 'is', null)
    .where('expires_at', '>', sql<Date>`now()`)
    .orderBy('created_at')
    .limit(100)
    .execute();
  const told = new Set<string>();
  let pushed = 0;
  for (const r of requests) {
    try {
      const candidates = await findRequestCandidates(db, {
        requestId: r.id,
        clientId: r.client_id,
        matterType: r.matter_type,
        km: push.radiusKm,
        limit: push.maxAdvocates,
      });
      for (const advocateId of candidates) {
        if (told.has(advocateId)) continue;
        if ((await sentSince(advocateId, push.gapHours)) > 0) continue;
        if ((await sentSince(advocateId, 24)) >= push.perDay) continue;
        told.add(advocateId);
        const out = await notify('open_request.nearby', {
          recipients: [advocateId],
          data: { requestId: r.id },
          dedupeKey: `open_request.nearby:${r.id}`,
        });
        pushed += out.filter((o) => o.created).length;
      }
      await db
        .updateTable('open_requests')
        .set({ notified_at: new Date() })
        .where('id', '=', r.id)
        .execute();
    } catch (err) {
      logger.error({ err, requestId: r.id }, 'open request push failed');
    }
  }
  return { notified: requests.length, pushed };
}

// ---------------------------------------------------------------------------------------------
// Purge (job `purge.open_requests`, daily)
// ---------------------------------------------------------------------------------------------

/** Ended (closed, expired, removed) more than 180 days ago, with their per-advocate rows. */
const purgeable = () =>
  db
    .selectFrom('open_requests')
    .where('status', 'in', ['closed', 'expired', 'removed'])
    .where(
      'ended_at',
      '<',
      sql<Date>`now() - make_interval(days => ${RETENTION.endedOpenRequestsDays})`,
    );

export async function countOpenRequestsToPurge(): Promise<{ wouldDelete: number }> {
  const row = await purgeable()
    .select(sql<string>`count(*)`.as('n'))
    .executeTakeFirstOrThrow();
  return { wouldDelete: Number(row.n) };
}

export async function purgeOpenRequests(): Promise<{ deleted: number }> {
  const ids = (await purgeable().select('id').limit(5000).execute()).map((r) => r.id);
  if (ids.length === 0) return { deleted: 0 };
  // The leads and chats an accept created stay; the link to the request is set to null.
  const res = await db.deleteFrom('open_requests').where('id', 'in', ids).executeTakeFirst();
  return { deleted: Number(res.numDeletedRows) };
}
