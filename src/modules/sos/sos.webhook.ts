import express, { type Request, type Response, Router } from 'express';
import { sql } from 'kysely';
import { VIDEO } from '../../config/video.js';
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { type VideoEvent, videoProvider } from '../../lib/providers/video.js';
import { redis } from '../../lib/redis.js';
import { asyncHandler } from '../../lib/http.js';
import { addEvent } from './sos.core.js';
import { emitTo, userRoom } from './sos.realtime.js';
import { closeRooms, durationSql } from './sos.video.js';

/**
 * POST /v1/webhooks/livekit (plans/11v-sos-video.md). No user auth: the LiveKit signature in
 * `Authorization` (JWT over the raw body's sha256) is required; missing / bad → 401
 * WEBHOOK_SIGNATURE_INVALID and nothing changes. Mounted before express.json (raw body needed).
 * Events are deduped by id (Redis, 24 h). Unknown rooms → 200, ignored.
 */
type CallRow = {
  id: string;
  incident_id: string;
  caller_id: string | null;
  callee_id: string | null;
  status: string;
};

const people = (c: CallRow) => [c.caller_id, c.callee_id].filter((x): x is string => x !== null);

async function joined(c: CallRow, identity: string): Promise<void> {
  const column = identity === c.caller_id ? 'caller_joined_at' : 'callee_joined_at';
  await db
    .updateTable('sos_calls')
    .set({ [column]: sql<Date>`coalesce(${sql.ref(column)}, now())` })
    .where('id', '=', c.id)
    .execute();
  const started = await db
    .updateTable('sos_calls')
    .set({ media_started_at: sql<Date>`now()` })
    .where('id', '=', c.id)
    .where('status', '=', 'active')
    .where('media_started_at', 'is', null)
    .where('caller_joined_at', 'is not', null)
    .where('callee_joined_at', 'is not', null)
    .returning('id')
    .executeTakeFirst();
  if (!started) return;
  await addEvent(db, c.incident_id, 'call_media_started', null, { callId: c.id });
  emitTo(people(c).map(userRoom), 'sos:call:media', {
    callId: c.id,
    incidentId: c.incident_id,
    state: 'connected',
  });
}

async function finished(c: CallRow): Promise<void> {
  const ended = await db
    .updateTable('sos_calls')
    .set({
      status: 'ended',
      ended_at: sql<Date>`now()`,
      end_reason: 'media_ended',
      duration_sec: durationSql,
    })
    .where('id', '=', c.id)
    .where('status', '=', 'active')
    .returning(['duration_sec'])
    .executeTakeFirst();
  await db
    .updateTable('sos_calls')
    .set({ room_closed_at: sql<Date>`coalesce(room_closed_at, now())` })
    .where('id', '=', c.id)
    .execute();
  if (!ended) return;
  const durationSec = ended.duration_sec ?? 0;
  await addEvent(db, c.incident_id, 'call_ended', null, {
    callId: c.id,
    reason: 'media_ended',
    durationSec,
  });
  emitTo(people(c).map(userRoom), 'sos:call:ended', {
    callId: c.id,
    incidentId: c.incident_id,
    reason: 'media_ended',
    durationSec,
  });
}

/** Applies one verified event. Exported for tests. */
export async function handleVideoEvent(ev: VideoEvent): Promise<'done' | 'ignored' | 'duplicate'> {
  if (!ev.room?.startsWith('sos_')) return 'ignored';
  if (ev.id) {
    const fresh = await redis.set(`lk:wh:${ev.id}`, '1', 'EX', VIDEO.webhookDedupeSec, 'NX');
    if (fresh !== 'OK') return 'duplicate';
  }
  const c = (await db
    .selectFrom('sos_calls')
    .select(['id', 'incident_id', 'caller_id', 'callee_id', 'status'])
    .where('room_name', '=', ev.room)
    .executeTakeFirst()) as CallRow | undefined;
  if (!c) return 'ignored';

  const isMember = ev.identity !== null && people(c).includes(ev.identity);
  switch (ev.event) {
    case 'participant_joined':
      if (!isMember) {
        logger.warn({ callId: c.id }, 'livekit: unknown participant joined an SOS room; ignored');
        return 'ignored';
      }
      if (c.status !== 'active') return 'ignored';
      await joined(c, ev.identity!);
      return 'done';
    case 'participant_left':
    case 'participant_connection_aborted': {
      if (!isMember || c.status !== 'active') return 'ignored';
      const other = people(c).filter((p) => p !== ev.identity);
      emitTo(other.map(userRoom), 'sos:call:media', {
        callId: c.id,
        incidentId: c.incident_id,
        state: 'peer_left',
      });
      return 'done';
    }
    case 'room_finished':
      await finished(c);
      return 'done';
    default:
      return 'ignored';
  }
}

/**
 * Runner (SOS tick): answered calls where the two people were not both in the room within 60 s
 * → ended `join_failed` + room closed. Also retries room closes that failed (last 10 min).
 * Only with a real video provider.
 */
export async function expireUnjoinedCalls(): Promise<number> {
  if ((await videoProvider()).name === 'none') return 0;
  const due = await db
    .updateTable('sos_calls')
    .set({
      status: 'ended',
      ended_at: sql<Date>`now()`,
      end_reason: 'join_failed',
      duration_sec: 0,
    })
    .where('status', '=', 'active')
    .where('media_started_at', 'is', null)
    .where('answered_at', '<=', sql<Date>`now() - make_interval(secs => ${VIDEO.joinTimeoutSec})`)
    .returning(['id', 'incident_id', 'caller_id', 'callee_id', 'status', 'room_name'])
    .execute();
  for (const c of due) {
    await addEvent(db, c.incident_id, 'call_ended', null, {
      callId: c.id,
      reason: 'join_failed',
      durationSec: 0,
    });
    emitTo(people(c).map(userRoom), 'sos:call:ended', {
      callId: c.id,
      incidentId: c.incident_id,
      reason: 'join_failed',
      durationSec: 0,
    });
  }
  const retry = await db
    .selectFrom('sos_calls')
    .select(['id', 'room_name'])
    .where('status', '=', 'ended')
    .where('answered_at', 'is not', null)
    .where('room_closed_at', 'is', null)
    .where('room_name', 'is not', null)
    .where('ended_at', '>', sql<Date>`now() - interval '10 minutes'`)
    .where('ended_at', '<', sql<Date>`now() - interval '5 seconds'`)
    .limit(50)
    .execute();
  await closeRooms([...due, ...retry]);
  return due.length;
}

export const livekitWebhookRouter = Router();
livekitWebhookRouter.post(
  '/',
  express.raw({ type: () => true, limit: '64kb' }),
  asyncHandler(async (req: Request, res: Response) => {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    let ev: VideoEvent;
    try {
      ev = await (await videoProvider()).verifyWebhook(raw, req.get('authorization'));
    } catch {
      throw new AppError(401, 'WEBHOOK_SIGNATURE_INVALID', 'Invalid webhook signature.');
    }
    await handleVideoEvent(ev);
    res.status(200).json({ ok: true });
  }),
);
