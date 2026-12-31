import { sql } from 'kysely';
import { ACCEPTED_STATUSES, OPEN_STATUSES, SOS, type SosCategory } from '../../config/sos.js';
import { db } from '../../db/kysely.js';
import { decrypt } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { distanceM } from '../../lib/geo.js';
import { logger } from '../../lib/logger.js';
import type { Executor } from '../auth/auth.repo.js';
import { findSosThreadId, systemMessage } from '../chat/chat.threads.js';
import { avatarUrlFor } from '../files/files.service.js';
import { notify } from '../notifications/notify.js';
import { messageMeta, messageView } from './sos.message-view.js';
import { emitTo, sosRoom, userRoom } from './sos.realtime.js';
import { closeRooms, durationSql, videoAvailable } from './sos.video.js';

/**
 * Shared SOS pieces: loading incidents, who may see what, the views, the event log, ending an
 * incident and its calls. Used by the requester, responder, call, admin and job code.
 */

export const incidentColumns = [
  'i.id',
  'i.code',
  'i.raised_by',
  'i.raised_role',
  'i.category',
  'i.status',
  'i.current_band_km',
  'i.countdown_ends_at',
  'i.activated_at',
  'i.first_accept_at',
  'i.first_reach_at',
  'i.last_activity_at',
  'i.cancelled_at',
  'i.resolved_at',
  'i.resolution',
  'i.address_text',
  'i.note_enc',
  'i.accuracy_m',
  'i.share_live_location',
  'i.band_started_at',
  'i.last_wave_at',
  'i.unanswered_alerted_at',
  'i.false_alert_reported_at',
  'i.created_at',
  'i.last_location_at',
  'i.message_text_enc',
  'i.message_audio_file_id',
  'i.message_image_file_ids',
  'i.message_video_file_id',
  'i.message_video_thumb_file_id',
  'i.message_updated_at',
] as const;

export async function loadIncident(dbx: Executor, id: string) {
  return dbx
    .selectFrom('sos_incidents as i')
    .select([
      ...incidentColumns,
      sql<number>`ST_Y(coalesce(i.last_location, i.location)::geometry)`.as('lat'),
      sql<number>`ST_X(coalesce(i.last_location, i.location)::geometry)`.as('lng'),
    ])
    .where('i.id', '=', id)
    .executeTakeFirst();
}
export type IncidentRow = NonNullable<Awaited<ReturnType<typeof loadIncident>>>;

/** Who raised it: a client or a colleague (advocate). Never a name or a place. */
export const requesterTypeOf = (i: { raised_role: string | null }): 'client' | 'advocate' =>
  i.raised_role === 'advocate' ? 'advocate' : 'client';

/** True while the user has their own SOS in countdown / active / responding. */
export async function hasOwnOpenSos(dbx: Executor, userId: string): Promise<boolean> {
  const row = await dbx
    .selectFrom('sos_incidents')
    .select('id')
    .where('raised_by', '=', userId)
    .where('status', 'in', [...OPEN_STATUSES])
    .executeTakeFirst();
  return row !== undefined;
}

/** The next (wider) search ring, or null at the widest. */
export const nextRing = (ring: number | null) => SOS.ringsKm.find((r) => r > (ring ?? 0)) ?? null;

/**
 * Where the search is: the current ring and when it widens next. nextRingAt is null at the widest
 * ring, once enough advocates accepted, and when the SOS is not live.
 */
export function ringInfo(
  i: { status: string; current_band_km: number | null; band_started_at: Date | null },
  accepted: number,
) {
  const live = i.status === 'active' || i.status === 'responding';
  const next = nextRing(i.current_band_km);
  const nextRingAt =
    live && accepted < SOS.stopWideningAt && next !== null && i.band_started_at
      ? new Date(i.band_started_at.getTime() + SOS.ringStepSec * 1000).toISOString()
      : null;
  return { currentRingKm: i.current_band_km, nextRingAt };
}

export const isOpen = (status: string) => (OPEN_STATUSES as readonly string[]).includes(status);
export const isLive = (status: string) => status === 'active' || status === 'responding';

/** The time the incident ended (resolved / cancelled / false alert), or null while open. */
export function endedAt(i: IncidentRow): Date | null {
  if (isOpen(i.status)) return null;
  return i.resolved_at ?? i.cancelled_at ?? i.last_activity_at;
}

// ---------------------------------------------------------------------------
// Event log (timeline of the report)
// ---------------------------------------------------------------------------

export async function addEvent(
  dbx: Executor,
  incidentId: string,
  type: string,
  actorId: string | null,
  data: Record<string, unknown> = {},
): Promise<void> {
  await dbx
    .insertInto('sos_events')
    .values({ incident_id: incidentId, type, actor_id: actorId, data: JSON.stringify(data) })
    .execute();
}

const EVENT_TEXT: Record<string, (d: Record<string, unknown>) => string> = {
  created: () => 'SOS raised (countdown started)',
  auth_via_refresh: () => 'Raised with the refresh token (session had expired)',
  activated: () => 'SOS sent',
  cancelled: () => 'Cancelled during the countdown',
  wave: (d) => `Alert sent to ${String(d.notified)} advocate(s) within ${String(d.band)} km`,
  band_widened: (d) => `Search widened to ${String(d.band)} km`,
  message_set: () => 'SOS message added or changed',
  contacts_alerted: (d) =>
    `Trusted contacts: ${String(d.pushed)} alerted in the app, ${String(d.smsPending)} waiting for SMS (later)`,
  accepted: () => 'An advocate accepted',
  declined: () => 'An advocate declined',
  on_the_way: () => 'An advocate is on the way',
  reached: (d) =>
    d.confirmed ? 'An advocate reached (location confirmed)' : 'An advocate reached',
  withdrawn: () => 'An advocate withdrew',
  false_alert_reported: () => 'Reported as a false alert by a responder',
  false_alert_confirmed: () => 'False alert confirmed by an admin',
  false_alert_dismissed: () => 'False-alert report dismissed by an admin',
  unanswered_alert: () => 'Admins alerted: no acceptance in 10 minutes',
  call_started: () => 'Call started',
  call_answered: () => 'Call answered',
  call_media_started: () => 'Video connected (both joined)',
  call_ended: (d) =>
    d.reason === 'missed'
      ? 'Call missed'
      : d.reason === 'declined'
        ? 'Call declined'
        : `Call ended${d.durationSec ? ` (${String(d.durationSec)} s)` : ''}`,
  ended: (d) =>
    d.resolution === 'marked_safe'
      ? 'Marked safe'
      : d.resolution === 'timed_out'
        ? 'Closed after 6 hours without activity'
        : d.resolution === 'admin_closed'
          ? 'Closed by an admin'
          : 'Ended',
};

export async function timeline(incidentId: string) {
  const rows = await db
    .selectFrom('sos_events')
    .select(['type', 'data', 'at'])
    .where('incident_id', '=', incidentId)
    .orderBy('at')
    .orderBy('id')
    .execute();
  return rows.map((r) => ({
    kind: r.type,
    text: (EVENT_TEXT[r.type] ?? (() => r.type))((r.data ?? {}) as Record<string, unknown>),
    at: r.at.toISOString(),
  }));
}

// ---------------------------------------------------------------------------
// Who is asking
// ---------------------------------------------------------------------------

export type Access = 'requester' | 'responder' | 'alerted' | 'contact' | null;

export async function accessOf(userId: string, i: IncidentRow): Promise<Access> {
  if (i.raised_by === userId) return 'requester';
  const r = await db
    .selectFrom('sos_responders')
    .select('status')
    .where('incident_id', '=', i.id)
    .where('advocate_id', '=', userId)
    .executeTakeFirst();
  if (r && (ACCEPTED_STATUSES as readonly string[]).includes(r.status)) return 'responder';
  const contact = await db
    .selectFrom('trusted_contacts')
    .select('id')
    .where('user_id', '=', i.raised_by)
    .where('linked_user_id', '=', userId)
    .where('link_status', '=', 'confirmed')
    .executeTakeFirst();
  if (contact) return 'contact';
  return r ? 'alerted' : null;
}

/** Loads the incident and the caller's access; 404 when the caller has none of `allowed`. */
export async function incidentFor(userId: string, id: string, allowed: Access[]) {
  const i = await loadIncident(db, id);
  if (!i) throw AppError.notFound('SOS not found.');
  const access = await accessOf(userId, i);
  if (!allowed.includes(access)) throw AppError.notFound('SOS not found.');
  return { incident: i, access };
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export async function counts(incidentId: string) {
  const row = await db
    .selectFrom('sos_responders')
    .select([
      sql<string>`count(*)`.as('notified'),
      sql<string>`count(*) filter (where seen_at is not null)`.as('seen'),
      sql<string>`count(*) filter (where status in ('accepted','on_the_way','reached'))`.as(
        'accepted',
      ),
      sql<string>`count(*) filter (where status = 'reached')`.as('reached'),
    ])
    .where('incident_id', '=', incidentId)
    .executeTakeFirstOrThrow();
  return {
    notified: Number(row.notified),
    seen: Number(row.seen),
    accepted: Number(row.accepted),
    reached: Number(row.reached),
  };
}

export async function acceptedResponders(incidentId: string) {
  return db
    .selectFrom('sos_responders as r')
    .innerJoin('users as u', 'u.id', 'r.advocate_id')
    .select([
      'r.advocate_id',
      'r.status',
      'r.eta_sec',
      'r.reach_confirmed',
      'r.accepted_at',
      'r.reached_at',
      'u.full_name',
      'u.avatar_file_id',
      sql<number | null>`ST_Y(r.last_location::geometry)`.as('lat'),
      sql<number | null>`ST_X(r.last_location::geometry)`.as('lng'),
    ])
    .where('r.incident_id', '=', incidentId)
    .where('r.status', 'in', [...ACCEPTED_STATUSES])
    .orderBy('r.accepted_at')
    .execute();
}

type ResponderRow = Awaited<ReturnType<typeof acceptedResponders>>[number];

export async function responderView(r: ResponderRow, i: { lat: number; lng: number }) {
  return {
    id: r.advocate_id,
    name: r.full_name,
    photoUrl: await avatarUrlFor(r.avatar_file_id),
    status: r.status,
    distanceKm:
      r.lat !== null && r.lng !== null
        ? Math.round(distanceM({ lat: r.lat, lng: r.lng }, i) / 100) / 10
        : null,
    etaSec: r.eta_sec,
    reachConfirmed: r.reach_confirmed,
  };
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export function noteOf(i: IncidentRow): string | null {
  if (!i.note_enc) return null;
  try {
    return decrypt(i.note_enc);
  } catch (err) {
    logger.error({ err, incidentId: i.id }, 'sos note could not be decrypted');
    return null;
  }
}

/** Full incident view for the requester, accepted responders and confirmed contacts. */
export async function incidentView(i: IncidentRow, access: Access) {
  const responders = await acceptedResponders(i.id);
  const showLocation = access === 'requester' || access === 'responder' || access === 'contact';
  const showMessage = access === 'requester' || access === 'responder';
  const c = await counts(i.id);
  return {
    id: i.id,
    code: i.code,
    status: i.status,
    category: i.category as SosCategory,
    requesterType: requesterTypeOf(i),
    band: i.current_band_km,
    ...ringInfo(i, c.accepted),
    myRole: access,
    countdownEndsAt: i.countdown_ends_at.toISOString(),
    createdAt: i.created_at.toISOString(),
    activatedAt: iso(i.activated_at),
    endedAt: iso(endedAt(i)),
    resolution: i.resolution,
    counts: c,
    responders: await Promise.all(responders.map((r) => responderView(r, i))),
    participants: [i.raised_by, ...responders.map((r) => r.advocate_id)],
    chatThreadId: access === 'contact' ? null : await findSosThreadId(db, i.id),
    lastLocation: showLocation
      ? { lat: i.lat, lng: i.lng, at: iso(i.last_location_at ?? i.created_at) }
      : null,
    addressText: access === 'contact' ? null : i.address_text,
    note: access === 'requester' || access === 'responder' ? noteOf(i) : null,
    ...messageMeta(i),
    /** The SOS message content: only for the requester and accepted responders. */
    message: showMessage && messageMeta(i).hasMessage ? await messageView(i) : null,
    videoAvailable: await videoAvailable(),
  };
}
export type IncidentView = Awaited<ReturnType<typeof incidentView>>;

/** Realtime `sos:status` to the room and the requester. */
export async function publishStatus(incidentId: string): Promise<void> {
  const i = await loadIncident(db, incidentId);
  if (!i) return;
  const c = await counts(i.id);
  emitTo([sosRoom(i.id), userRoom(i.raised_by)], 'sos:status', {
    incidentId: i.id,
    status: i.status,
    band: i.current_band_km,
    ...ringInfo(i, c.accepted),
    counts: c,
  });
}

// ---------------------------------------------------------------------------
// Ending
// ---------------------------------------------------------------------------

/** Ends every ringing / active call of the incident (optionally only those with `userId`). */
export async function endCalls(
  incidentId: string,
  reason: 'incident_ended' | 'withdrawn' | 'missed',
  userId?: string,
): Promise<number> {
  const rows = await db
    .updateTable('sos_calls')
    .set({
      status: sql`case when status = 'ringing' then 'missed' else 'ended' end`,
      ended_at: sql<Date>`now()`,
      end_reason: reason,
      duration_sec: durationSql,
    })
    .where('incident_id', '=', incidentId)
    .where('status', 'in', ['ringing', 'active'])
    .$if(userId !== undefined, (q) =>
      q.where((eb) => eb.or([eb('caller_id', '=', userId!), eb('callee_id', '=', userId!)])),
    )
    .returning([
      'id',
      'caller_id',
      'callee_id',
      'answered_at',
      'status',
      'room_name',
      'duration_sec',
    ])
    .execute();
  for (const c of rows) {
    const durationSec = c.duration_sec ?? 0;
    await addEvent(db, incidentId, 'call_ended', null, {
      callId: c.id,
      reason: c.status === 'missed' ? 'missed' : reason,
      durationSec,
    });
    const people = [c.caller_id, c.callee_id].filter((x): x is string => x !== null);
    emitTo(people.map(userRoom), 'sos:call:ended', {
      callId: c.id,
      incidentId,
      reason: c.status === 'missed' ? 'missed' : reason,
      durationSec,
    });
  }
  await closeRooms(rows.filter((c) => c.answered_at !== null));
  return rows.length;
}

/**
 * Ends an open incident: resolved (marked_safe / timed_out / admin_closed) or false_alert. Ends calls,
 * closes alert screens, tells the room, pushes `sos.ended`. False when it was already ended.
 */
export async function endIncident(
  incidentId: string,
  end:
    | { status: 'resolved'; resolution: 'marked_safe' | 'timed_out' | 'admin_closed' }
    | { status: 'false_alert' },
  actorId: string | null,
): Promise<boolean> {
  const now = new Date();
  const updated = await db
    .updateTable('sos_incidents')
    .set({
      status: end.status,
      resolution: end.status === 'resolved' ? end.resolution : null,
      resolved_at: now,
      last_activity_at: now,
      next_check_at: null,
    })
    .where('id', '=', incidentId)
    .where('status', 'in', ['active', 'responding'])
    .returning(['id', 'raised_by'])
    .executeTakeFirst();
  if (!updated) return false;
  const resolution = end.status === 'resolved' ? end.resolution : null;
  await addEvent(db, incidentId, 'ended', actorId, { status: end.status, resolution });
  await endCalls(incidentId, 'incident_ended');

  const threadId = await findSosThreadId(db, incidentId);
  if (threadId) await systemMessage(db, threadId, 'SOS ended');

  emitTo([sosRoom(incidentId), userRoom(updated.raised_by)], 'sos:ended', {
    incidentId,
    status: end.status,
    resolution,
  });
  const responders = await db
    .selectFrom('sos_responders')
    .select(['advocate_id', 'status'])
    .where('incident_id', '=', incidentId)
    .execute();
  const pending = responders.filter((r) => r.status === 'notified' || r.status === 'seen');
  emitTo(
    pending.map((r) => userRoom(r.advocate_id)),
    'sos:closed',
    { incidentId, reason: 'ended' },
  );
  const accepted = responders
    .filter((r) => (ACCEPTED_STATUSES as readonly string[]).includes(r.status))
    .map((r) => r.advocate_id);
  const contacts = await db
    .selectFrom('trusted_contacts')
    .select('linked_user_id')
    .where('user_id', '=', updated.raised_by)
    .where('link_status', '=', 'confirmed')
    .where('linked_user_id', 'is not', null)
    .execute();
  const recipients = [
    ...accepted,
    ...contacts.map((c) => c.linked_user_id!),
    // The requester is told when someone else ended it.
    ...(actorId === updated.raised_by ? [] : [updated.raised_by]),
  ];
  void notify('sos.ended', {
    recipients,
    data: { incidentId, resolution: resolution ?? end.status },
    dedupeKey: `sos.ended:${incidentId}`,
  });
  return true;
}
