import { sql } from 'kysely';
import { ACCEPTED_STATUSES, SOS, type SosCategory } from '../../config/sos.js';
import { db } from '../../db/kysely.js';
import { roundKm } from '../../lib/geo.js';
import { logger } from '../../lib/logger.js';
import { findSosCandidates } from '../advocates/locations.repo.js';
import { createSosThread, systemMessage } from '../chat/chat.threads.js';
import { notifyAdmins } from '../notifications/admin-notify.js';
import { repushNotification } from '../notifications/deliveries.js';
import { notify } from '../notifications/notify.js';
import {
  addEvent,
  endCalls,
  endIncident,
  loadIncident,
  publishStatus,
  requesterTypeOf,
  type IncidentRow,
} from './sos.core.js';
import { emitTo, userRoom } from './sos.realtime.js';
import { expireUnjoinedCalls } from './sos.webhook.js';

/**
 * Alerting (plans/11-sos.md §2, §5): activation, waves by band (2 → 5 → 10 km), widening, repeat
 * pushes, the 10 km re-check, the category-A "unanswered" admin alert, ringing timeouts and the
 * 6 h idle close. The 2 s runner tick is the safety net; activation normally happens through the
 * in-process timer set at create (or send-now), so wave 1 leaves within about a second.
 */

const TICK_LEASE_SEC = 5;

async function acceptedCount(incidentId: string): Promise<number> {
  const row = await db
    .selectFrom('sos_responders')
    .select(sql<string>`count(*)`.as('n'))
    .where('incident_id', '=', incidentId)
    .where('status', 'in', [...ACCEPTED_STATUSES])
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

async function alertedIds(incidentId: string): Promise<string[]> {
  const rows = await db
    .selectFrom('sos_responders')
    .select('advocate_id')
    .where('incident_id', '=', incidentId)
    .execute();
  return rows.map((r) => r.advocate_id);
}

/** One wave in `band`: newly eligible advocates get the alert (push + realtime). */
export async function wave(i: IncidentRow, band: number): Promise<number> {
  const candidates = await findSosCandidates(db, {
    requester: i.raised_by,
    at: { lat: i.lat, lng: i.lng },
    bandKm: band,
    exclude: await alertedIds(i.id),
    limit: SOS.waveCap,
  });
  let notified = 0;
  for (const c of candidates) {
    const distanceKm = roundKm(c.distance_m / 1000);
    const row = await db
      .insertInto('sos_responders')
      .values({
        incident_id: i.id,
        advocate_id: c.id,
        band_km: band,
        distance_km: (c.distance_m / 1000).toFixed(2),
      })
      .onConflict((oc) => oc.columns(['incident_id', 'advocate_id']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (!row) continue;
    notified += 1;
    const payload = {
      incidentId: i.id,
      category: i.category as SosCategory,
      distanceKm,
      raisedAt: i.created_at.toISOString(),
      band,
      requesterType: requesterTypeOf(i),
    };
    emitTo([userRoom(c.id)], 'sos:incoming', payload);
    const [result] = await notify('sos.incoming', {
      recipients: [c.id],
      data: {
        incidentId: i.id,
        category: i.category,
        distanceKm,
        band,
        requesterType: requesterTypeOf(i),
      },
      dedupeKey: `sos.incoming:${i.id}`,
    });
    await db
      .updateTable('sos_responders')
      .set({
        notification_id: result?.notificationId ?? null,
        push_count: 1,
        last_push_at: new Date(),
      })
      .where('id', '=', row.id)
      .execute();
  }
  await db
    .updateTable('sos_incidents')
    .set({ last_wave_at: new Date() })
    .where('id', '=', i.id)
    .execute();
  await addEvent(db, i.id, 'wave', null, { band, notified });
  return notified;
}

async function widenTo(incidentId: string, band: number, reason: string) {
  await db
    .updateTable('sos_incidents')
    .set({ current_band_km: band, band_started_at: new Date() })
    .where('id', '=', incidentId)
    .execute();
  await addEvent(db, incidentId, 'band_widened', null, { band, reason });
}

const nextBand = (band: number | null) => SOS.bandsKm.find((b) => b > (band ?? 0)) ?? null;

/** Wave in the current band; while fewer than 3 advocates were reached, widen at once. */
export async function runWaves(incidentId: string): Promise<void> {
  for (;;) {
    const i = await loadIncident(db, incidentId);
    if (!i || (i.status !== 'active' && i.status !== 'responding')) return;
    if ((await acceptedCount(i.id)) >= SOS.stopWideningAt) return;
    await wave(i, i.current_band_km ?? SOS.bandsKm[0]);
    const reached = (await alertedIds(i.id)).length;
    const next = nextBand(i.current_band_km);
    if (reached >= SOS.minReach || next === null) return;
    await widenTo(i.id, next, 'few_advocates');
  }
}

/** Confirmed trusted contacts get a push; the others are logged as "SMS later". */
async function alertContacts(i: IncidentRow): Promise<void> {
  const contacts = await db
    .selectFrom('trusted_contacts')
    .select(['id', 'linked_user_id', 'link_status'])
    .where('user_id', '=', i.raised_by)
    .where('opted_out_at', 'is', null)
    .execute();
  const linked = contacts
    .filter((c) => c.link_status === 'confirmed' && c.linked_user_id)
    .map((c) => c.linked_user_id!);
  if (linked.length > 0) {
    await notify('sos.contact_alert', {
      recipients: linked,
      data: { incidentId: i.id },
      dedupeKey: `sos.contact_alert:${i.id}`,
    });
  }
  await addEvent(db, i.id, 'contacts_alerted', null, {
    pushed: linked.length,
    smsPending: contacts.length - linked.length,
  });
}

/**
 * countdown → active, exactly once (the UPDATE is the guard). `force` = send-now (no wait for the
 * countdown). Returns false when it was not due, already active or cancelled.
 */
export async function activateIfDue(incidentId: string, force = false): Promise<boolean> {
  const now = new Date();
  const row = await db
    .updateTable('sos_incidents')
    .set({
      status: 'active',
      activated_at: now,
      current_band_km: SOS.bandsKm[0],
      band_started_at: now,
      last_activity_at: now,
      next_check_at: sql<Date>`now() + make_interval(secs => ${TICK_LEASE_SEC})`,
    })
    .where('id', '=', incidentId)
    .where('status', '=', 'countdown')
    .$if(!force, (q) => q.where('countdown_ends_at', '<=', sql<Date>`now()`))
    .returning(['id'])
    .executeTakeFirst();
  if (!row) return false;
  await addEvent(db, incidentId, 'activated', null, { band: SOS.bandsKm[0], sendNow: force });
  const i = (await loadIncident(db, incidentId))!;
  const threadId = await createSosThread(db, incidentId, i.raised_by);
  await systemMessage(db, threadId, 'SOS sent. Nearby verified advocates are being alerted.');
  await runWaves(incidentId);
  await alertContacts(i);
  await publishStatus(incidentId);
  return true;
}

/** Fast path: activate when the countdown ends (in this process). */
export function scheduleActivation(incidentId: string, at: Date): void {
  const ms = Math.max(0, at.getTime() - Date.now()) + 50;
  const timer = setTimeout(() => {
    activateIfDue(incidentId).catch((err: unknown) =>
      logger.error({ err, incidentId }, 'sos activation failed (the tick will retry)'),
    );
  }, ms);
  timer.unref();
}

/** Widening by time, the 10 km re-check, repeat pushes, the unanswered alert. */
export async function processLive(incidentId: string): Promise<void> {
  const i = await loadIncident(db, incidentId);
  if (!i || (i.status !== 'active' && i.status !== 'responding')) return;
  const now = Date.now();
  const accepted = await acceptedCount(i.id);
  const band = i.current_band_km ?? SOS.bandsKm[0];

  if (accepted < SOS.stopWideningAt) {
    const next = nextBand(band);
    const bandAgeSec =
      (now - (i.band_started_at ?? i.activated_at ?? i.created_at).getTime()) / 1000;
    if (next !== null && bandAgeSec >= SOS.widenAfterSec[i.category as SosCategory]) {
      await widenTo(i.id, next, 'timeout');
      await runWaves(i.id);
      await publishStatus(i.id);
    } else if (
      next === null &&
      (!i.last_wave_at || now - i.last_wave_at.getTime() >= SOS.recheckAtMaxBandSec * 1000)
    ) {
      if ((await wave(i, band)) > 0) await publishStatus(i.id);
    }
  }

  if (accepted < SOS.maxResponders) {
    const due = await db
      .selectFrom('sos_responders')
      .select(['id', 'advocate_id', 'notification_id', 'push_count'])
      .where('incident_id', '=', i.id)
      .where('status', '=', 'notified')
      .where('push_count', '<', SOS.maxPushes)
      .where('notification_id', 'is not', null)
      // No repeat pushes to an advocate who raised their own SOS meanwhile.
      .where(
        sql<boolean>`not exists (select 1 from sos_incidents own
          where own.raised_by = sos_responders.advocate_id
            and own.status in ('countdown', 'active', 'responding'))`,
      )
      .where(
        'last_push_at',
        '<=',
        sql<Date>`now() - make_interval(secs => ${SOS.repeatPushEverySec})`,
      )
      .execute();
    for (const r of due) {
      await db
        .updateTable('sos_responders')
        .set({ push_count: r.push_count + 1, last_push_at: new Date() })
        .where('id', '=', r.id)
        .execute();
      await repushNotification(r.notification_id!, r.advocate_id);
    }
  }

  if (
    i.category === 'A' &&
    !i.first_accept_at &&
    !i.unanswered_alerted_at &&
    i.activated_at &&
    now - i.activated_at.getTime() >= SOS.unansweredAfterMin * 60_000
  ) {
    const set = await db
      .updateTable('sos_incidents')
      .set({ unanswered_alerted_at: new Date() })
      .where('id', '=', i.id)
      .where('unanswered_alerted_at', 'is', null)
      .returning('id')
      .executeTakeFirst();
    if (set) {
      await addEvent(db, i.id, 'unanswered_alert', null);
      await notifyAdmins('sos.unanswered', {
        data: { incidentId: i.id },
        context: { code: i.code },
        dedupeKey: `sos.unanswered:${i.id}`,
      });
    }
  }
}

/** Ringing calls past their time → missed. */
export async function expireRingingCalls(): Promise<number> {
  const due = await db
    .selectFrom('sos_calls')
    .select(['id', 'incident_id'])
    .where('status', '=', 'ringing')
    .where('ring_expires_at', '<=', sql<Date>`now()`)
    .limit(200)
    .execute();
  let n = 0;
  for (const c of due) {
    const rows = await db
      .updateTable('sos_calls')
      .set({ status: 'missed', ended_at: new Date(), end_reason: 'missed' })
      .where('id', '=', c.id)
      .where('status', '=', 'ringing')
      .returning(['caller_id', 'callee_id'])
      .executeTakeFirst();
    if (!rows) continue;
    n += 1;
    await addEvent(db, c.incident_id, 'call_ended', null, { callId: c.id, reason: 'missed' });
    emitTo(
      [rows.caller_id, rows.callee_id].filter((x): x is string => x !== null).map(userRoom),
      'sos:call:ended',
      { callId: c.id, incidentId: c.incident_id, reason: 'missed' },
    );
  }
  return n;
}

/**
 * Runner tick (every 2 s): claims due incidents (FOR UPDATE SKIP LOCKED + a short lease, so two
 * processes never handle the same one), then activates / processes each. Also expires calls.
 */
export async function runSosTick(): Promise<{
  incidents: number;
  missedCalls: number;
  joinFailed: number;
}> {
  const claimed = await sql<{ id: string; status: string }>`
    UPDATE sos_incidents i
       SET next_check_at = now() + make_interval(secs => ${TICK_LEASE_SEC})
     WHERE i.id IN (
       SELECT id FROM sos_incidents
        WHERE status IN ('countdown', 'active', 'responding')
          AND next_check_at IS NOT NULL
          AND next_check_at <= now()
        ORDER BY next_check_at
        LIMIT 50
        FOR UPDATE SKIP LOCKED)
    RETURNING i.id, i.status`.execute(db);
  for (const row of claimed.rows) {
    try {
      if (row.status === 'countdown') await activateIfDue(row.id);
      else await processLive(row.id);
    } catch (err) {
      logger.error({ err, incidentId: row.id }, 'sos tick failed for one incident');
    }
  }
  return {
    incidents: claimed.rows.length,
    missedCalls: await expireRingingCalls(),
    joinFailed: await expireUnjoinedCalls(),
  };
}

/** Every minute: open incidents idle for 6 h → resolved / timed_out. */
export async function runSosStaleCheck(): Promise<{ closed: number }> {
  const stale = await db
    .selectFrom('sos_incidents')
    .select('id')
    .where('status', 'in', ['active', 'responding'])
    .where(
      'last_activity_at',
      '<',
      sql<Date>`now() - make_interval(hours => ${SOS.idleCloseHours})`,
    )
    .limit(200)
    .execute();
  let closed = 0;
  for (const s of stale) {
    if (await endIncident(s.id, { status: 'resolved', resolution: 'timed_out' }, null)) closed += 1;
  }
  return { closed };
}

export { endCalls };
