import { sql } from 'kysely';
import { SOS } from '../../config/sos.js';
import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { insertAudit } from '../audit/audit.repo.js';
import {
  addEvent,
  counts,
  endedAt,
  endIncident,
  isLive,
  loadIncident,
  noteOf,
  requesterTypeOf,
  ringInfo,
  timeline,
} from './sos.core.js';
import { messageMeta } from './sos.message-view.js';
import type { AdminListQuery } from './sos.schemas.js';

/**
 * Admin SOS routes (plans/11-sos.md §3.3): moderator + super. Every change and every full view
 * (it holds a location) is audited.
 */
type Actor = { adminId: string; ip: string | null };

const isIso = (v: string | null) => v !== null && !Number.isNaN(Date.parse(v));

export async function list(q: AdminListQuery) {
  const after = q.cursor ? decodeCursor(q.cursor, [isIso, isUuidValue]) : undefined;
  const rows = await db
    .selectFrom('sos_incidents as i')
    .innerJoin('users as u', 'u.id', 'i.raised_by')
    .select([
      'i.id',
      'i.code',
      'i.category',
      'i.raised_role',
      'i.status',
      'i.resolution',
      'i.created_at',
      'i.activated_at',
      'i.first_accept_at',
      'i.resolved_at',
      'i.cancelled_at',
      'i.false_alert_reported_at',
      'u.id as raised_by',
      'u.full_name',
      sql<string>`(select count(*) from sos_responders r where r.incident_id = i.id)`.as(
        'notified',
      ),
      sql<string>`(select count(*) from sos_responders r where r.incident_id = i.id and r.status in ('accepted','on_the_way','reached'))`.as(
        'accepted',
      ),
    ])
    .$if(q.status === 'open', (qb) =>
      qb.where('i.status', 'in', ['countdown', 'active', 'responding']),
    )
    .$if(q.status !== undefined && q.status !== 'open', (qb) =>
      qb.where('i.status', '=', q.status!),
    )
    .$if(q.category !== undefined, (qb) => qb.where('i.category', '=', q.category!))
    .$if(q.requesterType === 'advocate', (qb) => qb.where('i.raised_role', '=', 'advocate'))
    .$if(q.requesterType === 'client', (qb) =>
      qb.where((eb) =>
        eb.or([eb('i.raised_role', '!=', 'advocate'), eb('i.raised_role', 'is', null)]),
      ),
    )
    .$if(q.from !== undefined, (qb) => qb.where('i.created_at', '>=', new Date(q.from!)))
    .$if(q.to !== undefined, (qb) => qb.where('i.created_at', '<', new Date(q.to!)))
    .$if(q.falseAlertReported !== undefined, (qb) =>
      qb.where('i.false_alert_reported_at', q.falseAlertReported ? 'is not' : 'is', null),
    )
    .$if(after !== undefined, (qb) =>
      qb.where((eb) =>
        eb.or([
          eb('i.created_at', '<', new Date(after![0]!)),
          eb.and([eb('i.created_at', '=', new Date(after![0]!)), eb('i.id', '<', after![1]!)]),
        ]),
      ),
    )
    .orderBy('i.created_at', 'desc')
    .orderBy('i.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: page.map((r) => ({
      id: r.id,
      code: r.code,
      category: r.category,
      requesterType: requesterTypeOf(r),
      status: r.status,
      resolution: r.resolution,
      raisedBy: { id: r.raised_by, name: r.full_name },
      createdAt: r.created_at.toISOString(),
      activatedAt: r.activated_at?.toISOString() ?? null,
      firstAcceptAt: r.first_accept_at?.toISOString() ?? null,
      endedAt: (r.resolved_at ?? r.cancelled_at)?.toISOString() ?? null,
      counts: { notified: Number(r.notified), accepted: Number(r.accepted) },
      falseAlertReported: r.false_alert_reported_at !== null,
    })),
    nextCursor:
      rows.length > q.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null,
  };
}

async function mustLoad(id: string) {
  const i = await loadIncident(db, id);
  if (!i) throw AppError.notFound('SOS not found.');
  return i;
}

export async function view(id: string, actor: Actor) {
  const i = await mustLoad(id);
  const [user, responders, calls, reports] = await Promise.all([
    db
      .selectFrom('users')
      .select(['id', 'full_name', 'role', 'phone_e164'])
      .where('id', '=', i.raised_by)
      .executeTakeFirst(),
    db
      .selectFrom('sos_responders as r')
      .innerJoin('users as u', 'u.id', 'r.advocate_id')
      .select([
        'r.advocate_id',
        'u.full_name',
        'r.status',
        'r.band_km',
        'r.distance_km',
        'r.notified_at',
        'r.accepted_at',
        'r.reached_at',
        'r.reach_confirmed',
        'r.push_count',
      ])
      .where('r.incident_id', '=', id)
      .orderBy('r.notified_at')
      .execute(),
    db
      .selectFrom('sos_calls')
      .select([
        'id',
        'caller_id',
        'callee_id',
        'status',
        'started_at',
        'answered_at',
        'ended_at',
        'end_reason',
      ])
      .where('incident_id', '=', id)
      .orderBy('started_at')
      .execute(),
    db
      .selectFrom('reports')
      .select(['id', 'reporter_id', 'note', 'status', 'created_at'])
      .where('target_type', '=', 'sos')
      .where('target_id', '=', id)
      .execute(),
  ]);
  await insertAudit(db, {
    actorType: 'admin',
    actorId: actor.adminId,
    action: 'sos.view',
    targetType: 'sos_incident',
    targetId: id,
    ip: actor.ip,
  });
  return {
    id: i.id,
    code: i.code,
    category: i.category,
    requesterType: requesterTypeOf(i),
    status: i.status,
    resolution: i.resolution,
    band: i.current_band_km,
    ...ringInfo(i, (await counts(id)).accepted),
    raisedBy: user
      ? { id: user.id, name: user.full_name, role: user.role, phone: user.phone_e164 }
      : null,
    createdAt: i.created_at.toISOString(),
    activatedAt: i.activated_at?.toISOString() ?? null,
    firstAcceptAt: i.first_accept_at?.toISOString() ?? null,
    firstReachAt: i.first_reach_at?.toISOString() ?? null,
    endedAt: endedAt(i)?.toISOString() ?? null,
    location: { lat: i.lat, lng: i.lng, at: (i.last_location_at ?? i.created_at).toISOString() },
    addressText: i.address_text,
    note: noteOf(i),
    // Admins see only that there is a message (and its type), never the text or the audio.
    ...messageMeta(i),
    counts: await counts(id),
    responders: responders.map((r) => ({
      id: r.advocate_id,
      name: r.full_name,
      status: r.status,
      bandKm: r.band_km,
      distanceKm: r.distance_km === null ? null : Number(r.distance_km),
      notifiedAt: r.notified_at.toISOString(),
      acceptedAt: r.accepted_at?.toISOString() ?? null,
      reachedAt: r.reached_at?.toISOString() ?? null,
      reachConfirmed: r.reach_confirmed,
      pushes: r.push_count,
    })),
    calls: calls.map((c) => ({
      id: c.id,
      callerId: c.caller_id,
      calleeId: c.callee_id,
      status: c.status,
      startedAt: c.started_at.toISOString(),
      answeredAt: c.answered_at?.toISOString() ?? null,
      endedAt: c.ended_at?.toISOString() ?? null,
      endReason: c.end_reason,
    })),
    falseAlertReports: reports.map((r) => ({
      id: r.id,
      reporterId: r.reporter_id,
      note: r.note,
      status: r.status,
      createdAt: r.created_at.toISOString(),
    })),
    timeline: await timeline(id),
  };
}

export async function close(id: string, reason: string, actor: Actor) {
  const i = await mustLoad(id);
  if (i.status === 'countdown') {
    await db
      .updateTable('sos_incidents')
      .set({
        status: 'cancelled',
        cancelled_at: new Date(),
        cancel_reason: 'admin',
        next_check_at: null,
      })
      .where('id', '=', id)
      .where('status', '=', 'countdown')
      .execute();
  } else if (!(await endIncident(id, { status: 'resolved', resolution: 'admin_closed' }, null))) {
    throw AppError.conflict('SOS_STATE_CONFLICT', 'This SOS has already ended.');
  }
  await insertAudit(db, {
    actorType: 'admin',
    actorId: actor.adminId,
    action: 'sos.close',
    targetType: 'sos_incident',
    targetId: id,
    ip: actor.ip,
    meta: { reason },
  });
  return view(id, actor);
}

async function upsertSettings(userId: string, values: Record<string, Date | null>) {
  await db
    .insertInto('sos_settings')
    .values({ user_id: userId, ...values })
    .onConflict((oc) => oc.column('user_id').doUpdateSet(values))
    .execute();
}

/**
 * Confirm: the incident becomes `false_alert` (ended if still open), the requester gets a 24 h
 * cooldown, and 2 confirmed in 90 days suspend their SOS. Dismiss: reports closed, nothing else.
 */
export async function reviewFalseAlert(
  id: string,
  decision: 'confirm' | 'dismiss',
  note: string | undefined,
  actor: Actor,
) {
  const i = await mustLoad(id);
  let suspended = false;
  if (decision === 'confirm') {
    if (i.status === 'false_alert') {
      throw AppError.conflict('SOS_STATE_CONFLICT', 'Already confirmed as a false alert.');
    }
    if (isLive(i.status)) {
      await endIncident(id, { status: 'false_alert' }, null);
    } else {
      await db
        .updateTable('sos_incidents')
        .set({ status: 'false_alert', resolution: null, next_check_at: null })
        .where('id', '=', id)
        .execute();
    }
    await db
      .updateTable('sos_incidents')
      .set({ false_alert_reviewed_by: actor.adminId })
      .where('id', '=', id)
      .execute();
    await addEvent(db, id, 'false_alert_confirmed', null);
    await upsertSettings(i.raised_by, {
      cooldown_until: new Date(Date.now() + SOS.cooldownHours * 3600_000),
    });
    const n = await db
      .selectFrom('sos_incidents')
      .select(sql<string>`count(*)`.as('n'))
      .where('raised_by', '=', i.raised_by)
      .where('status', '=', 'false_alert')
      .where(
        'created_at',
        '>',
        sql<Date>`now() - make_interval(days => ${SOS.falseAlertWindowDays})`,
      )
      .executeTakeFirstOrThrow();
    if (Number(n.n) >= SOS.falseAlertsToSuspend) {
      await upsertSettings(i.raised_by, { sos_suspended_at: new Date() });
      suspended = true;
    }
  } else {
    await addEvent(db, id, 'false_alert_dismissed', null);
  }
  await db
    .updateTable('reports')
    .set({
      status: decision === 'confirm' ? 'actioned' : 'dismissed',
      resolved_by: actor.adminId,
      resolution: note ?? decision,
      resolved_at: new Date(),
    })
    .where('target_type', '=', 'sos')
    .where('target_id', '=', id)
    .where('status', '=', 'open')
    .execute();
  await insertAudit(db, {
    actorType: 'admin',
    actorId: actor.adminId,
    action: `sos.false_alert.${decision}`,
    targetType: 'sos_incident',
    targetId: id,
    ip: actor.ip,
    meta: { note: note ?? null, suspended },
  });
  return { ...(await view(id, actor)), requesterSuspended: suspended };
}

async function mustUser(userId: string) {
  const u = await db
    .selectFrom('users')
    .select('id')
    .where('id', '=', userId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (!u) throw AppError.notFound('User not found.');
}

async function userSosState(userId: string) {
  const s = await db
    .selectFrom('sos_settings')
    .select(['sos_suspended_at', 'cooldown_until', 'limit_lifted_until'])
    .where('user_id', '=', userId)
    .executeTakeFirst();
  const future = (d: Date | null | undefined) =>
    d && d.getTime() > Date.now() ? d.toISOString() : null;
  return {
    userId,
    sosSuspendedAt: s?.sos_suspended_at?.toISOString() ?? null,
    cooldownUntil: future(s?.cooldown_until),
    limitLiftedUntil: future(s?.limit_lifted_until),
  };
}

export async function setSuspended(userId: string, on: boolean, reason: string, actor: Actor) {
  await mustUser(userId);
  await upsertSettings(
    userId,
    on ? { sos_suspended_at: new Date() } : { sos_suspended_at: null, cooldown_until: null },
  );
  await insertAudit(db, {
    actorType: 'admin',
    actorId: actor.adminId,
    action: on ? 'sos.suspend' : 'sos.unsuspend',
    targetType: 'user',
    targetId: userId,
    ip: actor.ip,
    meta: { reason },
  });
  return userSosState(userId);
}

export async function liftLimit(userId: string, actor: Actor) {
  await mustUser(userId);
  await upsertSettings(userId, {
    limit_lifted_until: new Date(Date.now() + SOS.limitLiftHours * 3600_000),
  });
  await insertAudit(db, {
    actorType: 'admin',
    actorId: actor.adminId,
    action: 'sos.limit_lift',
    targetType: 'user',
    targetId: userId,
    ip: actor.ip,
  });
  return userSosState(userId);
}
