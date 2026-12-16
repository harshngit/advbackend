import { sql } from 'kysely';
import { ACCEPTED_STATUSES, SOS } from '../../config/sos.js';
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import { videoProvider } from '../../lib/providers/video.js';
import { avatarUrlFor } from '../files/files.service.js';
import { notify } from '../notifications/notify.js';
import { addEvent, incidentFor, isLive } from './sos.core.js';
import { emitTo, isOnline, userRoom } from './sos.realtime.js';

/**
 * SOS call CONTROL layer (no audio / video code; plans/11-sos.md "Video provider plug-in guide").
 * A call is between the requester and ONE accepted responder; either side can start it. Only they
 * can answer / decline / end it. Ringing calls become `missed` after 45 s (runner). Calls end when
 * the incident ends or the responder withdraws. Nothing is recorded; times go into the incident log.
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
};

async function view(c: CallRow, forUser: string, withJoin: boolean) {
  const provider = videoProvider();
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
    provider: provider.name,
    videoAvailable: provider.available,
    providerData: withJoin
      ? await provider.joinData({
          callId: c.id,
          incidentId: c.incident_id,
          userId: forUser,
          participants,
        })
      : null,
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

  const call = (await db
    .insertInto('sos_calls')
    .values({
      incident_id: incidentId,
      caller_id: userId,
      callee_id: callee,
      provider: videoProvider().name,
      ring_expires_at: sql<Date>`now() + make_interval(secs => ${SOS.callRingSec})`,
    })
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
    videoAvailable: videoProvider().available,
    ringsUntil: new Date(Date.now() + SOS.callRingSec * 1000).toISOString(),
  });
  if (!(await isOnline(callee))) {
    void notify('sos.call', {
      recipients: [callee],
      data: { incidentId, callId: call.id },
      dedupeKey: `sos.call:${call.id}`,
    });
  }
  return view(call, userId, true);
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
  if (c.caller_id) emitTo([userRoom(c.caller_id)], 'sos:call:answered', { callId, incidentId });
  return view(updated, userId, true);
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
  return view(updated, userId, false);
}

/** POST /v1/sos/:id/calls/:callId/end (either side; a ringing call ended by the caller = missed) */
export async function end(userId: string, incidentId: string, callId: string) {
  const c = await loadCall(userId, incidentId, callId);
  const updated = (await db
    .updateTable('sos_calls')
    .set({
      status: sql`case when status = 'ringing' then 'missed' else 'ended' end`,
      ended_at: new Date(),
      end_reason: sql`case when status = 'ringing' then 'cancelled' else 'hung_up' end`,
    })
    .where('id', '=', callId)
    .where('status', 'in', ['ringing', 'active'])
    .returningAll()
    .executeTakeFirst()) as CallRow | undefined;
  if (!updated) throw callConflict(c.status);
  const durationSec =
    updated.answered_at && updated.ended_at
      ? Math.round((updated.ended_at.getTime() - updated.answered_at.getTime()) / 1000)
      : 0;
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
  });
  return view(updated, userId, false);
}
