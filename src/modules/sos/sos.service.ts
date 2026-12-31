import { sql } from 'kysely';
import { ACCEPTED_STATUSES, OPEN_STATUSES, SOS } from '../../config/sos.js';
import { db } from '../../db/kysely.js';
import { encrypt } from '../../lib/crypto.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { pointSql, type LatLng } from '../../lib/geo.js';
import type { UserRole } from '../../lib/jwt.js';
import { findSosCandidates } from '../advocates/locations.repo.js';
import { activateIfDue, scheduleActivation } from './sos.alerting.js';
import {
  acceptedResponders,
  addEvent,
  endIncident,
  endedAt,
  incidentFor,
  incidentView,
  isLive,
  isOpen,
  loadIncident,
  timeline,
} from './sos.core.js';
import { emitTo, sosRoom, userRoom } from './sos.realtime.js';
import type { CreateSosBody, HistoryQuery, SettingsBody } from './sos.schemas.js';
import { messageColumns } from './sos.message.js';
import { messageMeta, NO_MESSAGE } from './sos.message-view.js';

/** Requester side of an SOS (plans/11-sos.md §3.1). */

const tooMany = (code: string, message: string, extra: Record<string, unknown> = {}) =>
  new AppError(429, code, message, { details: extra });

export async function getSettingsRow(userId: string) {
  return db.selectFrom('sos_settings').selectAll().where('user_id', '=', userId).executeTakeFirst();
}

/** POST /v1/sos */
export async function create(
  user: { userId: string; role: UserRole; via: 'access_token' | 'refresh_token' },
  body: CreateSosBody,
) {
  if (!(SOS.raiseRoles as readonly string[]).includes(user.role)) {
    throw AppError.forbidden('SOS is not available for this account.');
  }
  const settings = await getSettingsRow(user.userId);
  if (settings?.sos_suspended_at) {
    throw AppError.forbidden('SOS has been suspended for this account.', 'SOS_SUSPENDED');
  }
  if (settings?.cooldown_until && settings.cooldown_until.getTime() > Date.now()) {
    throw tooMany('SOS_COOLDOWN', 'SOS is paused after a confirmed false alert.', {
      until: settings.cooldown_until.toISOString(),
    });
  }

  const open = await db
    .selectFrom('sos_incidents')
    .select(['id', 'status'])
    .where('raised_by', '=', user.userId)
    .where('status', 'in', [...OPEN_STATUSES])
    .executeTakeFirst();
  if (open) {
    throw AppError.conflict('SOS_ALREADY_ACTIVE', 'You already have an open SOS.', {
      incident: { id: open.id, status: open.status },
    });
  }

  const lifted = settings?.limit_lifted_until && settings.limit_lifted_until.getTime() > Date.now();
  if (!lifted) {
    const used = await db
      .selectFrom('sos_incidents')
      .select(sql<string>`count(*)`.as('n'))
      .where('raised_by', '=', user.userId)
      .where('status', '!=', 'cancelled') // countdown cancels don't count
      .where('created_at', '>', sql<Date>`now() - interval '24 hours'`)
      .executeTakeFirstOrThrow();
    if (Number(used.n) >= SOS.perDayLimit) {
      throw tooMany('SOS_LIMIT_REACHED', `You can raise up to ${SOS.perDayLimit} SOS in 24 hours.`);
    }
  }

  const countdownSec = body.countdownSec ?? settings?.countdown_sec ?? SOS.countdown.defaultSec;
  const category = body.category ?? (settings?.default_category as 'A' | 'B' | undefined) ?? 'A';
  const point = pointSql(body.location);
  const now = new Date();
  const endsAt = new Date(now.getTime() + countdownSec * 1000);
  const message = body.message ? await messageColumns(user.userId, body.message) : null;
  let row: { id: string };
  try {
    row = await db.transaction().execute(async (trx) => {
      const inserted = await trx
        .insertInto('sos_incidents')
        .values({
          raised_by: user.userId,
          raised_role: user.role,
          category,
          location: point,
          last_location: point,
          last_location_at: now,
          accuracy_m: body.location.accuracyM ?? null,
          address_text: body.addressText ?? null,
          note_enc: body.note ? encrypt(body.note) : null,
          countdown_ends_at: endsAt,
          next_check_at: endsAt,
          share_live_location: settings?.share_live_location ?? true,
          ...message,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await addEvent(trx, inserted.id, 'created', user.userId, { category, countdownSec });
      if (message)
        await addEvent(
          trx,
          inserted.id,
          'message_set',
          user.userId,
          messageMeta({ ...NO_MESSAGE, ...message }),
        );
      if (user.via === 'refresh_token') {
        await addEvent(trx, inserted.id, 'auth_via_refresh', user.userId);
      }
      return inserted;
    });
  } catch (err) {
    // Two taps at once: the one-open-SOS index answers for the second.
    if ((err as { code?: string }).code === '23505') {
      const again = await db
        .selectFrom('sos_incidents')
        .select(['id', 'status'])
        .where('raised_by', '=', user.userId)
        .where('status', 'in', [...OPEN_STATUSES])
        .executeTakeFirst();
      throw AppError.conflict('SOS_ALREADY_ACTIVE', 'You already have an open SOS.', {
        incident: again ? { id: again.id, status: again.status } : null,
      });
    }
    throw err;
  }
  scheduleActivation(row.id, endsAt);

  const [inRange, contacts] = await Promise.all([
    findSosCandidates(db, {
      requester: user.userId,
      at: body.location,
      bandKm: SOS.ringsKm[SOS.ringsKm.length - 1]!,
      exclude: [],
      limit: 500,
    }),
    db
      .selectFrom('trusted_contacts')
      .select(sql<string>`count(*)`.as('n'))
      .where('user_id', '=', user.userId)
      .executeTakeFirstOrThrow(),
  ]);
  const i = (await loadIncident(db, row.id))!;
  return {
    incident: await incidentView(i, 'requester'),
    preview: { advocatesInRange: inRange.length, contacts: Number(contacts.n) },
  };
}

async function own(userId: string, id: string) {
  return (await incidentFor(userId, id, ['requester'])).incident;
}

/** POST /v1/sos/:id/send-now */
export async function sendNow(userId: string, id: string) {
  const i = await own(userId, id);
  if (i.status === 'countdown') await activateIfDue(id, true);
  else if (!isLive(i.status)) {
    throw AppError.conflict('SOS_STATE_CONFLICT', 'This SOS has already ended.');
  }
  return { incident: await incidentView((await loadIncident(db, id))!, 'requester') };
}

/** POST /v1/sos/:id/cancel: only during the countdown (nobody was alerted yet). */
export async function cancel(userId: string, id: string, reason: string | undefined) {
  await own(userId, id);
  const row = await db
    .updateTable('sos_incidents')
    .set({
      status: 'cancelled',
      cancelled_at: new Date(),
      cancel_reason: reason ?? null,
      next_check_at: null,
    })
    .where('id', '=', id)
    .where('status', '=', 'countdown')
    .returning('id')
    .executeTakeFirst();
  if (!row) {
    throw AppError.conflict(
      'SOS_STATE_CONFLICT',
      'This SOS was already sent. Use "I am safe" to end it.',
    );
  }
  await addEvent(db, id, 'cancelled', userId, { reason: reason ?? null });
  emitTo([sosRoom(id), userRoom(userId)], 'sos:ended', {
    incidentId: id,
    status: 'cancelled',
    resolution: null,
  });
}

/** POST /v1/sos/:id/resolve: "I'm safe". */
export async function resolve(userId: string, id: string) {
  const i = await own(userId, id);
  if (i.status === 'countdown') {
    throw AppError.conflict('SOS_STATE_CONFLICT', 'Cancel the countdown instead.');
  }
  const ended = await endIncident(id, { status: 'resolved', resolution: 'marked_safe' }, userId);
  if (!ended) throw AppError.conflict('SOS_STATE_CONFLICT', 'This SOS has already ended.');
  return { incident: await incidentView((await loadIncident(db, id))!, 'requester') };
}

/** GET /v1/sos/active: the caller's open SOS, or null (→ 204). */
export async function active(userId: string) {
  const open = await db
    .selectFrom('sos_incidents')
    .select('id')
    .where('raised_by', '=', userId)
    .where('status', 'in', [...OPEN_STATUSES])
    .executeTakeFirst();
  if (!open) return null;
  return { incident: await incidentView((await loadIncident(db, open.id))!, 'requester') };
}

/** GET /v1/sos/:id: requester, accepted responders, confirmed contacts. */
export async function get(userId: string, id: string) {
  const { incident, access } = await incidentFor(userId, id, ['requester', 'responder', 'contact']);
  return { incident: await incidentView(incident, access) };
}

/**
 * Locations from the requester (→ room) or an accepted responder (→ requester only). Used by the
 * REST batch and the socket `sos:location`. Points are kept 90 days.
 */
export async function recordLocations(
  userId: string,
  id: string,
  points: (LatLng & { accuracyM?: number | null; recordedAt?: string | null })[],
) {
  const { incident: i, access } = await incidentFor(userId, id, ['requester', 'responder']);
  const allowed = access === 'requester' ? isOpen(i.status) : isLive(i.status);
  if (!allowed) throw AppError.conflict('SOS_STATE_CONFLICT', 'This SOS has ended.');
  const now = Date.now();
  const rows = points.map((p) => {
    const t = p.recordedAt ? Date.parse(p.recordedAt) : now;
    const at = Number.isFinite(t) && t <= now + 60_000 && t >= now - 3600_000 ? t : now;
    return { ...p, at: new Date(Math.min(at, now)) };
  });
  rows.sort((a, b) => a.at.getTime() - b.at.getTime());
  await db
    .insertInto('sos_location_points')
    .values(
      rows.map((p) => ({
        incident_id: id,
        user_id: userId,
        location: pointSql(p),
        accuracy_m: p.accuracyM ?? null,
        recorded_at: p.at,
      })),
    )
    .execute();
  const last = rows[rows.length - 1]!;
  if (access === 'requester') {
    await db
      .updateTable('sos_incidents')
      .set({
        last_location: pointSql(last),
        last_location_at: last.at,
        accuracy_m: last.accuracyM ?? null,
        last_activity_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    if (i.share_live_location) {
      emitTo([sosRoom(id)], 'sos:location', {
        incidentId: id,
        from: 'requester',
        lat: last.lat,
        lng: last.lng,
        accuracyM: last.accuracyM ?? null,
        at: last.at.toISOString(),
      });
    }
  } else {
    await db
      .updateTable('sos_responders')
      .set({ last_location: pointSql(last), last_location_at: last.at })
      .where('incident_id', '=', id)
      .where('advocate_id', '=', userId)
      .execute();
    // A responder's position goes ONLY to the requester.
    emitTo([userRoom(i.raised_by)], 'sos:location', {
      incidentId: id,
      from: 'responder',
      userId,
      lat: last.lat,
      lng: last.lng,
      accuracyM: last.accuracyM ?? null,
      at: last.at.toISOString(),
    });
  }
  return { stored: rows.length };
}

/** GET /v1/sos/:id/report: requester full; accepted responders without the trail / note. */
export async function report(userId: string, id: string) {
  const { incident: i, access } = await incidentFor(userId, id, ['requester', 'responder']);
  const responders = await acceptedResponders(id);
  const calls = await db
    .selectFrom('sos_calls')
    .select([
      'id',
      'caller_id',
      'callee_id',
      'status',
      'started_at',
      'answered_at',
      'ended_at',
      'duration_sec',
    ])
    .where('incident_id', '=', id)
    .orderBy('started_at')
    .execute();
  const maxBand = await db
    .selectFrom('sos_responders')
    .select(sql<number | null>`max(band_km)`.as('b'))
    .where('incident_id', '=', id)
    .executeTakeFirstOrThrow();
  return {
    summary: {
      code: i.code,
      category: i.category,
      status: i.status,
      raisedAt: i.created_at.toISOString(),
      activatedAt: i.activated_at?.toISOString() ?? null,
      firstAcceptAt: i.first_accept_at?.toISOString() ?? null,
      firstReachAt: i.first_reach_at?.toISOString() ?? null,
      endedAt: endedAt(i)?.toISOString() ?? null,
      resolution: i.resolution,
      maxBand: Math.max(maxBand.b ?? 0, i.current_band_km ?? 0) || null,
    },
    timeline: await timeline(id),
    responders: responders.map((r) => ({
      id: r.advocate_id,
      name: r.full_name,
      status: r.status,
      acceptedAt: r.accepted_at?.toISOString() ?? null,
      reachedAt: r.reached_at?.toISOString() ?? null,
      reachConfirmed: r.reach_confirmed,
    })),
    calls: calls.map((c) => ({
      id: c.id,
      callerId: c.caller_id,
      calleeId: c.callee_id,
      status: c.status,
      startedAt: c.started_at.toISOString(),
      answeredAt: c.answered_at?.toISOString() ?? null,
      endedAt: c.ended_at?.toISOString() ?? null,
      durationSec:
        c.duration_sec ??
        (c.answered_at && c.ended_at
          ? Math.round((c.ended_at.getTime() - c.answered_at.getTime()) / 1000)
          : 0),
    })),
    location: access === 'requester' ? { lat: i.lat, lng: i.lng } : null,
    pdf: null,
  };
}

const isIso = (v: string | null) => v !== null && !Number.isNaN(Date.parse(v));

/** GET /v1/sos/history: SOS I raised, or I responded to (accepted). Newest first. */
export async function history(userId: string, q: HistoryQuery) {
  const after = q.cursor ? decodeCursor(q.cursor, [isIso, isUuidValue]) : undefined;
  const base =
    q.role === 'raised'
      ? db
          .selectFrom('sos_incidents as i')
          .select(['i.id', 'i.code', 'i.category', 'i.status', 'i.resolution', 'i.created_at'])
          .select(sql<string | null>`null`.as('my_status'))
          .where('i.raised_by', '=', userId)
      : db
          .selectFrom('sos_incidents as i')
          .innerJoin('sos_responders as r', 'r.incident_id', 'i.id')
          .select(['i.id', 'i.code', 'i.category', 'i.status', 'i.resolution', 'i.created_at'])
          .select('r.status as my_status')
          .where('r.advocate_id', '=', userId)
          .where('r.accepted_at', 'is not', null);
  const rows = await base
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

  const [raised, responded, arrival] = await Promise.all([
    db
      .selectFrom('sos_incidents')
      .select(sql<string>`count(*)`.as('n'))
      .where('raised_by', '=', userId)
      .where('status', '!=', 'cancelled')
      .executeTakeFirstOrThrow(),
    db
      .selectFrom('sos_responders')
      .select(sql<string>`count(*)`.as('n'))
      .where('advocate_id', '=', userId)
      .where('status', 'in', [...ACCEPTED_STATUSES])
      .executeTakeFirstOrThrow(),
    db
      .selectFrom('sos_responders')
      .select(sql<number | null>`avg(extract(epoch from (reached_at - accepted_at)) / 60)`.as('m'))
      .where('advocate_id', '=', userId)
      .where('reached_at', 'is not', null)
      .executeTakeFirstOrThrow(),
  ]);
  return {
    items: page.map((r) => ({
      id: r.id,
      code: r.code,
      category: r.category,
      status: r.status,
      resolution: r.resolution,
      myStatus: r.my_status,
      createdAt: r.created_at.toISOString(),
    })),
    nextCursor:
      rows.length > q.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null,
    stats: {
      raised: Number(raised.n),
      responded: Number(responded.n),
      avgArrivalMin: arrival.m === null ? null : Math.round(Number(arrival.m)),
    },
  };
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function settingsView(row: Awaited<ReturnType<typeof getSettingsRow>>) {
  return {
    countdownSec: row?.countdown_sec ?? SOS.countdown.defaultSec,
    defaultCategory: (row?.default_category ?? 'A') as 'A' | 'B',
    shareLiveLocation: row?.share_live_location ?? true,
    smsFallback: row?.sms_fallback ?? true,
    criticalAlerts: row?.critical_alerts ?? true,
    notifyBarAssociation: row?.notify_bar_association ?? true,
    suspended: row?.sos_suspended_at != null,
    cooldownUntil:
      row?.cooldown_until && row.cooldown_until.getTime() > Date.now()
        ? row.cooldown_until.toISOString()
        : null,
  };
}

export async function getSettings(userId: string) {
  return settingsView(await getSettingsRow(userId));
}

export async function putSettings(userId: string, body: SettingsBody) {
  const values = {
    ...(body.countdownSec !== undefined && { countdown_sec: body.countdownSec }),
    ...(body.defaultCategory !== undefined && { default_category: body.defaultCategory }),
    ...(body.shareLiveLocation !== undefined && { share_live_location: body.shareLiveLocation }),
    ...(body.smsFallback !== undefined && { sms_fallback: body.smsFallback }),
    ...(body.criticalAlerts !== undefined && { critical_alerts: body.criticalAlerts }),
    ...(body.notifyBarAssociation !== undefined && {
      notify_bar_association: body.notifyBarAssociation,
    }),
  };
  await db
    .insertInto('sos_settings')
    .values({ user_id: userId, ...values })
    .onConflict((oc) => oc.column('user_id').doUpdateSet(values))
    .execute();
  return getSettings(userId);
}
