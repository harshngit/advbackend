import { sql } from 'kysely';
import { ACCEPTED_STATUSES, SOS } from '../../config/sos.js';
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import { distanceM, pointSql, roundKm } from '../../lib/geo.js';
import { addMember, findSosThreadId, removeMember, systemMessage } from '../chat/chat.threads.js';
import { avatarUrlFor } from '../files/files.service.js';
import { notifyAdmins } from '../notifications/admin-notify.js';
import { notify } from '../notifications/notify.js';
import { runWaves } from './sos.alerting.js';
import {
  acceptedResponders,
  addEvent,
  counts,
  endCalls,
  hasOwnOpenSos,
  isLive,
  loadIncident,
  noteOf,
  publishStatus,
  requesterTypeOf,
  responderView,
  type IncidentRow,
} from './sos.core.js';
import { messageMeta, messageView } from './sos.message-view.js';
import { emitTo, sosRoom, userRoom } from './sos.realtime.js';
import type { StatusBody } from './sos.schemas.js';

/**
 * Responder side (plans/11-sos.md §3.2): verified advocates who were alerted. Before accepting they
 * see only category, distance and time; the requester's name, exact location, note and chat come
 * with accept. Incidents they were not alerted to → 404.
 */

async function alerted(userId: string, id: string) {
  const i = await loadIncident(db, id);
  if (!i) throw AppError.notFound('SOS not found.');
  const r = await db
    .selectFrom('sos_responders')
    .selectAll()
    .where('incident_id', '=', id)
    .where('advocate_id', '=', userId)
    .executeTakeFirst();
  if (!r) throw AppError.notFound('SOS not found.');
  return { i, r };
}

const isAccepted = (status: string) => (ACCEPTED_STATUSES as readonly string[]).includes(status);
const ended = () => AppError.conflict('SOS_STATE_CONFLICT', 'This SOS has ended.');

function brief(
  i: IncidentRow,
  r: { distance_km: string | null; status: string },
  accepted: number,
) {
  return {
    incidentId: i.id,
    category: i.category as 'A' | 'B',
    requesterType: requesterTypeOf(i),
    distanceKm: r.distance_km === null ? null : roundKm(Number(r.distance_km)),
    raisedAt: i.created_at.toISOString(),
    status: i.status,
    acceptedCount: accepted,
    myStatus: r.status,
    // Before accept: only whether there is a message, never its content.
    ...messageMeta(i),
  };
}

/** GET /v1/sos/incoming: open alerts sent to me that I have not answered. */
export async function incoming(userId: string) {
  // While my own SOS is open I get no SOS alerts (plans/11a-advocate-sos.md).
  if (await hasOwnOpenSos(db, userId)) return { items: [], nextCursor: null };
  const rows = await db
    .selectFrom('sos_responders as r')
    .innerJoin('sos_incidents as i', 'i.id', 'r.incident_id')
    .select(['i.id'])
    .where('r.advocate_id', '=', userId)
    .where('r.status', 'in', ['notified', 'seen'])
    .where('i.status', 'in', ['active', 'responding'])
    .orderBy('i.created_at', 'desc')
    .limit(20)
    .execute();
  const items = [];
  for (const row of rows) {
    const { i, r } = await alerted(userId, row.id);
    items.push(brief(i, r, (await counts(i.id)).accepted));
  }
  return { items, nextCursor: null };
}

/** GET /v1/sos/:id/brief */
export async function getBrief(userId: string, id: string) {
  const { i, r } = await alerted(userId, id);
  return brief(i, r, (await counts(i.id)).accepted);
}

/** POST /v1/sos/:id/seen: stops the repeat pushes. */
export async function seen(userId: string, id: string) {
  await alerted(userId, id);
  await db
    .updateTable('sos_responders')
    .set({ status: 'seen', seen_at: new Date() })
    .where('incident_id', '=', id)
    .where('advocate_id', '=', userId)
    .where('status', '=', 'notified')
    .execute();
  await db
    .updateTable('sos_responders')
    .set({ seen_at: new Date() })
    .where('incident_id', '=', id)
    .where('advocate_id', '=', userId)
    .where('seen_at', 'is', null)
    .execute();
}

/** POST /v1/sos/:id/accept */
export async function accept(userId: string, id: string) {
  // First: same answer for any id, so it tells nothing about other incidents (plans/11a).
  if (await hasOwnOpenSos(db, userId)) {
    throw AppError.conflict(
      'SOS_OWN_ACTIVE',
      'You have your own open SOS. End it before accepting another.',
    );
  }
  await alerted(userId, id);
  const result = await db.transaction().execute(async (trx) => {
    const i = await trx
      .selectFrom('sos_incidents')
      .select(['id', 'status', 'raised_by', 'first_accept_at'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (!isLive(i.status)) throw ended();
    const me = await trx
      .selectFrom('sos_responders')
      .select('status')
      .where('incident_id', '=', id)
      .where('advocate_id', '=', userId)
      .executeTakeFirstOrThrow();
    if (isAccepted(me.status)) return { already: true, requester: i.raised_by };
    if (me.status === 'withdrawn') {
      throw AppError.conflict('SOS_STATE_CONFLICT', 'You withdrew from this SOS.');
    }
    const n = await trx
      .selectFrom('sos_responders')
      .select(sql<string>`count(*)`.as('n'))
      .where('incident_id', '=', id)
      .where('status', 'in', [...ACCEPTED_STATUSES])
      .executeTakeFirstOrThrow();
    if (Number(n.n) >= SOS.maxResponders) {
      throw AppError.conflict(
        'SOS_ALREADY_ACCEPTED',
        'Enough advocates have already accepted this SOS. Thank you.',
      );
    }
    const now = new Date();
    await trx
      .updateTable('sos_responders')
      .set({ status: 'accepted', accepted_at: now, seen_at: sql`coalesce(seen_at, now())` })
      .where('incident_id', '=', id)
      .where('advocate_id', '=', userId)
      .execute();
    await trx
      .updateTable('sos_incidents')
      .set({
        status: 'responding',
        first_accept_at: i.first_accept_at ?? now,
        last_activity_at: now,
      })
      .where('id', '=', id)
      .execute();
    await addEvent(trx, id, 'accepted', userId);
    const threadId = await findSosThreadId(trx, id);
    if (threadId) {
      await addMember(trx, threadId, userId);
      await systemMessage(trx, threadId, 'An advocate accepted and joined the chat.');
    }
    return { already: false, requester: i.raised_by, count: Number(n.n) + 1 };
  });

  const i = (await loadIncident(db, id))!;
  const responders = await acceptedResponders(id);
  const mine = responders.find((r) => r.advocate_id === userId)!;
  const view = await responderView(mine, i);
  if (!result.already) {
    emitTo([sosRoom(id), userRoom(i.raised_by)], 'sos:responder', {
      incidentId: id,
      responder: view,
    });
    await publishStatus(id);
    void notify('sos.update', {
      recipients: [i.raised_by],
      data: { incidentId: id, kind: 'accepted' },
      dedupeKey: `sos.update:${id}:${userId}:accepted`,
    });
    if ((result.count ?? 0) >= SOS.maxResponders) {
      const waiting = await db
        .selectFrom('sos_responders')
        .select('advocate_id')
        .where('incident_id', '=', id)
        .where('status', 'in', ['notified', 'seen'])
        .execute();
      emitTo(
        waiting.map((w) => userRoom(w.advocate_id)),
        'sos:closed',
        { incidentId: id, reason: 'enough_responders' },
      );
    }
  }
  const requester = await db
    .selectFrom('users')
    .select(['full_name', 'avatar_file_id'])
    .where('id', '=', i.raised_by)
    .executeTakeFirst();
  return {
    responder: view,
    requester: {
      id: i.raised_by,
      name: requester?.full_name ?? null,
      photoUrl: await avatarUrlFor(requester?.avatar_file_id ?? null),
    },
    exactLocation: {
      lat: i.lat,
      lng: i.lng,
      at: (i.last_location_at ?? i.created_at).toISOString(),
    },
    addressText: i.address_text,
    note: noteOf(i),
    /** The SOS message (text + a 5-minute audio link), or null when there is none. */
    message: messageMeta(i).hasMessage ? await messageView(i) : null,
    chatThreadId: await findSosThreadId(db, id),
    participants: [i.raised_by, ...responders.map((r) => r.advocate_id)],
  };
}

/** POST /v1/sos/:id/decline */
export async function decline(userId: string, id: string, reason?: string) {
  const { r } = await alerted(userId, id);
  if (isAccepted(r.status)) {
    throw AppError.conflict('SOS_STATE_CONFLICT', 'You accepted this SOS: withdraw instead.');
  }
  if (r.status === 'declined') return;
  await db
    .updateTable('sos_responders')
    .set({ status: 'declined', declined_at: new Date(), withdraw_reason: reason ?? null })
    .where('incident_id', '=', id)
    .where('advocate_id', '=', userId)
    .execute();
  await addEvent(db, id, 'declined', userId);
  await publishStatus(id);
}

/** POST /v1/sos/:id/status: on_the_way / reached (reach confirmed within 150 m). */
export async function setStatus(userId: string, id: string, body: StatusBody) {
  const { i, r } = await alerted(userId, id);
  if (!isAccepted(r.status)) throw AppError.notFound('SOS not found.');
  if (!isLive(i.status)) throw ended();
  if (body.status === 'on_the_way' && r.status === 'reached') {
    throw AppError.conflict('SOS_STATE_CONFLICT', 'You have already reached.');
  }
  const now = new Date();
  const confirmed =
    body.status === 'reached' && body.location
      ? distanceM(body.location, { lat: i.lat, lng: i.lng }) <= SOS.reachConfirmM
      : false;
  await db
    .updateTable('sos_responders')
    .set({
      status: body.status,
      ...(body.status === 'on_the_way' ? { on_the_way_at: now } : { reached_at: now }),
      ...(body.status === 'reached' && { reach_confirmed: confirmed }),
      ...(body.etaSec !== undefined && { eta_sec: body.etaSec }),
      ...(body.status === 'reached' && { eta_sec: 0 }),
      ...(body.location && { last_location: pointSql(body.location), last_location_at: now }),
    })
    .where('incident_id', '=', id)
    .where('advocate_id', '=', userId)
    .execute();
  await db
    .updateTable('sos_incidents')
    .set({
      last_activity_at: now,
      ...(body.status === 'reached' && !i.first_reach_at && { first_reach_at: now }),
    })
    .where('id', '=', id)
    .execute();
  await addEvent(db, id, body.status, userId, body.status === 'reached' ? { confirmed } : {});
  const mine = (await acceptedResponders(id)).find((x) => x.advocate_id === userId)!;
  const view = await responderView(mine, i);
  emitTo([sosRoom(id), userRoom(i.raised_by)], 'sos:responder', {
    incidentId: id,
    responder: view,
  });
  if (body.location) {
    emitTo([userRoom(i.raised_by)], 'sos:location', {
      incidentId: id,
      from: 'responder',
      userId,
      lat: body.location.lat,
      lng: body.location.lng,
      accuracyM: body.location.accuracyM ?? null,
      at: now.toISOString(),
    });
  }
  await publishStatus(id);
  void notify('sos.update', {
    recipients: [i.raised_by],
    data: { incidentId: id, kind: body.status },
    dedupeKey: `sos.update:${id}:${userId}:${body.status}`,
  });
  return { responder: view };
}

/**
 * POST /v1/sos/:id/withdraw. Ends this responder's calls and chat membership; when nobody accepted
 * is left, the incident goes back to `active` and widening resumes.
 */
export async function withdraw(userId: string, id: string, reason: string | undefined) {
  const { i, r } = await alerted(userId, id);
  if (!isAccepted(r.status)) throw AppError.notFound('SOS not found.');
  await withdrawResponder(i, userId, reason ?? null);
}

async function withdrawResponder(i: IncidentRow, userId: string, reason: string | null) {
  await db
    .updateTable('sos_responders')
    .set({ status: 'withdrawn', withdrawn_at: new Date(), withdraw_reason: reason })
    .where('incident_id', '=', i.id)
    .where('advocate_id', '=', userId)
    .execute();
  await addEvent(db, i.id, 'withdrawn', userId, { reason });
  await endCalls(i.id, 'withdrawn', userId);
  const threadId = await findSosThreadId(db, i.id);
  if (threadId) {
    await removeMember(db, threadId, userId);
    await systemMessage(db, threadId, 'An advocate withdrew.');
  }
  emitTo([sosRoom(i.id), userRoom(i.raised_by)], 'sos:responder', {
    incidentId: i.id,
    responder: { id: userId, status: 'withdrawn' },
  });
  if (isLive(i.status)) {
    const left = (await counts(i.id)).accepted;
    if (left === 0) {
      await db
        .updateTable('sos_incidents')
        .set({ status: 'active', band_started_at: new Date(), next_check_at: new Date() })
        .where('id', '=', i.id)
        .where('status', '=', 'responding')
        .execute();
      await runWaves(i.id);
    }
  }
  await publishStatus(i.id);
}

/**
 * POST /v1/sos/:id/false-alert: any alerted advocate. Opens a report for the moderators
 * (`sos.false_alert`), and takes the reporter off the incident. Nothing happens to the requester
 * until an admin confirms it.
 */
export async function reportFalseAlert(userId: string, id: string, note: string | undefined) {
  const { i, r } = await alerted(userId, id);
  const report = await db
    .insertInto('reports')
    .values({
      reporter_id: userId,
      target_type: 'sos',
      target_id: id,
      reason: 'false_alert',
      note: note ?? null,
    })
    .onConflict((oc) => oc.columns(['reporter_id', 'target_type', 'target_id']).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (report) {
    await db
      .updateTable('sos_incidents')
      .set({ false_alert_reported_by: userId, false_alert_reported_at: new Date() })
      .where('id', '=', id)
      .where('false_alert_reported_at', 'is', null)
      .execute();
    await addEvent(db, id, 'false_alert_reported', userId);
    await notifyAdmins('sos.false_alert', {
      data: { incidentId: id, reportId: report.id },
      context: { code: i.code },
      dedupeKey: `sos.false_alert:${id}`,
    });
  }
  if (isAccepted(r.status)) await withdrawResponder(i, userId, 'false_alert');
  else if (r.status === 'notified' || r.status === 'seen') await decline(userId, id, 'false_alert');
}
