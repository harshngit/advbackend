import { sql } from 'kysely';
import { ACCEPTED_STATUSES, SOS } from '../../config/sos.js';
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import { type VideoJoin, videoProvider } from '../../lib/providers/video.js';
import { roomNameFor } from '../../config/video.js';
import { avatarUrlFor } from '../files/files.service.js';
import { notify } from '../notifications/notify.js';
import { addEvent, incidentFor, isLive } from './sos.core.js';
import { emitTo, isOnline, userRoom } from './sos.realtime.js';
import { closeRooms, durationSql, joinFor, openRoom, videoAvailable } from './sos.video.js';

/**
 * SOS call CONTROL layer (no audio / video code; plans/11-sos.md "Video provider plug-in guide").
 * A call is between the requester and ONE accepted responder; either side can start it. Only they
 * can answer / decline / end it. Ringing calls become `missed` after 45 s (runner). Calls end when
 * the incident ends or the responder withdraws. Nothing is recorded; times go into the incident log.
 *
 * Video (plans/11v-sos-video.md): no token at start. On answer the room is created; the callee gets
 * their join data in the response, the caller gets theirs in `sos:call:answered` (own user room
 * only). `GET /v1/sos/:id/calls/:callId` gives a fresh token while the call is active (reconnects).
 * Media server down → the call still works for control, `providerData: null`, `videoAvailable: false`.
 */

type CallRow = {
  id: string;
  incident_id: string;
  caller_id: string | null;
  callee_id: string | null;
  status: string;
  provider: string;
  started_at: Date;
  answered_at: Date | null;
  ended_at: Date | null;
  end_reason: string | null;
  room_name: string | null;
  duration_sec: number | null;
  media_started_at: Date | null;
};

async function view(c: CallRow, join: VideoJoin | null, available?: boolean) {
  const provider = await videoProvider();
  const participants = [c.caller_id, c.callee_id].filter((x): x is string => x !== null);
  return {
    callId: c.id,
    incidentId: c.incident_id,
    callerId: c.caller_id,
    calleeId: c.callee_id,
    participants,
    status: c.status,
    startedAt: c.started_at.toISOString(),
    answeredAt: c.answered_at?.toISOString() ?? null,
    endedAt: c.ended_at?.toISOString() ?? null,
    endReason: c.end_reason,
    mediaStartedAt: c.media_started_at?.toISOString() ?? null,
    durationSec: c.duration_sec,
    provider: provider.name,
    videoAvailable: available ?? (await provider.available()),
    providerData: join,
  };
}

async function acceptedIds(incidentId: string): Promise<string[]> {
  const rows = await db
    .selectFrom('sos_responders')
    .select('advocate_id')
    .where('incident_id', '=', incidentId)
    .where('status', 'in', [...ACCEPTED_STATUSES])
    .execute();
  return rows.map((r) => r.advocate_id);
}

/** POST /v1/sos/:id/calls */
export async function startCall(userId: string, incidentId: string, calleeId?: string) {
  const { incident: i, access } = await incidentFor(userId, incidentId, ['requester', 'responder']);
  if (!isLive(i.status)) throw AppError.conflict('SOS_STATE_CONFLICT', 'This SOS has ended.');
  const responders = await acceptedIds(incidentId);
  let callee: string;
  if (access === 'requester') {
    if (calleeId) {
      if (!responders.includes(calleeId)) {
        throw AppError.validation([
          {
            location: 'body',
            path: 'calleeId',
            message: 'Pick an advocate who accepted this SOS.',
            code: 'custom',
          },
        ]);
      }
      callee = calleeId;
    } else if (responders.length === 1) {
      callee = responders[0]!;
    } else {
      throw AppError.validation([
        {
          location: 'body',
          path: 'calleeId',
          message: 'Pick which advocate to call.',
          code: 'custom',
        },
      ]);
    }
  } else {
    // A responder always calls the requester.
    callee = i.raised_by;
  }

  const busy = await db
    .selectFrom('sos_calls')
    .select('id')
    .where('incident_id', '=', incidentId)
    .where('status', 'in', ['ringing', 'active'])
    .where((eb) =>
      eb.or([
        eb.and([eb('caller_id', '=', userId), eb('callee_id', '=', callee)]),
        eb.and([eb('caller_id', '=', callee), eb('callee_id', '=', userId)]),
      ]),
    )
    .executeTakeFirst();
  if (busy) {
    throw AppError.conflict('SOS_CALL_IN_PROGRESS', 'A call between you is already going on.', {
      callId: busy.id,
    });
  }

  const inserted = await db
    .insertInto('sos_calls')
    .values({
      incident_id: incidentId,
      caller_id: userId,
      callee_id: callee,
      provider: (await videoProvider()).name,
      ring_expires_at: sql<Date>`now() + make_interval(secs => ${SOS.callRingSec})`,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const call = (await db
    .updateTable('sos_calls')
    .set({ room_name: roomNameFor(incidentId, inserted.id) })
    .where('id', '=', inserted.id)
    .returningAll()
    .executeTakeFirstOrThrow()) as CallRow;
  await db
    .updateTable('sos_incidents')
    .set({ last_activity_at: new Date() })
    .where('id', '=', incidentId)
    .execute();
  await addEvent(db, incidentId, 'call_started', userId, { callId: call.id });

  const caller = await db
    .selectFrom('users')
    .select(['full_name', 'avatar_file_id'])
    .where('id', '=', userId)
    .executeTakeFirst();
  emitTo([userRoom(callee)], 'sos:call:ringing', {
    callId: call.id,
    incidentId,
    from: {
      id: userId,
      name: caller?.full_name ?? null,
      photoUrl: await avatarUrlFor(caller?.avatar_file_id ?? null),
    },
    videoAvailable: await videoAvailable(),
    ringsUntil: new Date(Date.now() + SOS.callRingSec * 1000).toISOString(),
  });
  if (!(await isOnline(callee))) {
    void notify('sos.call', {
      recipients: [callee],
      data: { incidentId, callId: call.id },
      dedupeKey: `sos.call:${call.id}`,
    });
  }
  return view(call, null);
}

async function loadCall(userId: string, incidentId: string, callId: string) {
  const c = (await db
    .selectFrom('sos_calls')
    .selectAll()
    .where('id', '=', callId)
    .where('incident_id', '=', incidentId)
    .executeTakeFirst()) as CallRow | undefined;
  if (!c || (c.caller_id !== userId && c.callee_id !== userId)) {
    throw AppError.notFound('Call not found.');
  }
  return c;
}

const callConflict = (status: string) =>
  AppError.conflict('SOS_CALL_STATE_CONFLICT', `This call is ${status}.`);

/** POST /v1/sos/:id/calls/:callId/answer (callee) */
export async function answer(userId: string, incidentId: string, callId: string) {
  const c = await loadCall(userId, incidentId, callId);
  if (c.callee_id !== userId) throw AppError.notFound('Call not found.');
  const updated = (await db
    .updateTable('sos_calls')
    .set({ status: 'active', answered_at: new Date() })
    .where('id', '=', callId)
    .where('status', '=', 'ringing')
    .returningAll()
    .executeTakeFirst()) as CallRow | undefined;
  if (!updated) throw callConflict(c.status);
  await addEvent(db, incidentId, 'call_answered', userId, { callId });
  const opened = await openRoom(updated.room_name);
  const mine = opened ? await joinFor(updated.room_name, userId) : null;
  if (c.caller_id) {
    const theirs = opened ? await joinFor(updated.room_name, c.caller_id) : null;
    emitTo([userRoom(c.caller_id)], 'sos:call:answered', {
      callId,
      incidentId,
      videoAvailable: theirs !== null,
      providerData: theirs,
    });
  }
  return view(updated, mine, mine !== null);
}

/** GET /v1/sos/:id/calls/:callId (caller or callee): state + a fresh join token while active. */
export async function getCall(userId: string, incidentId: string, callId: string) {
  const c = await loadCall(userId, incidentId, callId);
  if (c.status !== 'active') return view(c, null);
  const join = await joinFor(c.room_name, userId);
  return view(c, join, join !== null);
}

/** POST /v1/sos/:id/calls/:callId/decline (callee) */
export async function decline(userId: string, incidentId: string, callId: string) {
  const c = await loadCall(userId, incidentId, callId);
  if (c.callee_id !== userId) throw AppError.notFound('Call not found.');
  const updated = (await db
    .updateTable('sos_calls')
    .set({ status: 'declined', ended_at: new Date(), end_reason: 'declined' })
    .where('id', '=', callId)
    .where('status', '=', 'ringing')
    .returningAll()
    .executeTakeFirst()) as CallRow | undefined;
  if (!updated) throw callConflict(c.status);
  await addEvent(db, incidentId, 'call_ended', userId, { callId, reason: 'declined' });
  if (c.caller_id) emitTo([userRoom(c.caller_id)], 'sos:call:declined', { callId, incidentId });
  return view(updated, null);
}

/** POST /v1/sos/:id/calls/:callId/end (either side; a ringing call ended by the caller = missed) */
export async function end(userId: string, incidentId: string, callId: string) {
  const c = await loadCall(userId, incidentId, callId);
  const updated = (await db
    .updateTable('sos_calls')
    .set({
      status: sql`case when status = 'ringing' then 'missed' else 'ended' end`,
      ended_at: sql<Date>`now()`,
      end_reason: sql`case when status = 'ringing' then 'cancelled' else 'hung_up' end`,
      duration_sec: durationSql,
    })
    .where('id', '=', callId)
    .where('status', 'in', ['ringing', 'active'])
    .returningAll()
    .executeTakeFirst()) as CallRow | undefined;
  if (!updated) throw callConflict(c.status);
  const durationSec = updated.duration_sec ?? 0;
  await addEvent(db, incidentId, 'call_ended', userId, {
    callId,
    reason: updated.end_reason,
    durationSec,
  });
  const other = c.caller_id === userId ? c.callee_id : c.caller_id;
  emitTo([userRoom(userId), ...(other ? [userRoom(other)] : [])], 'sos:call:ended', {
    callId,
    incidentId,
    reason: updated.end_reason,
    durationSec,
  });
  if (updated.answered_at) await closeRooms([updated]);
  return view(updated, null);
}
