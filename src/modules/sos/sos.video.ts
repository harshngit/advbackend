import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { logger } from '../../lib/logger.js';
import { type VideoJoin, videoProvider } from '../../lib/providers/video.js';

/**
 * Media-room helpers for SOS calls (plans/11v-sos-video.md). Tokens are made only for the caller or
 * callee of a call (never contacts, other responders or admins) and never stored or logged.
 */

/** `videoAvailable` everywhere: provider set and healthy (cached). */
export async function videoAvailable(): Promise<boolean> {
  return (await videoProvider()).available();
}

/** Join data for one participant, or null (no video / media server down). */
export async function joinFor(
  room: string | null,
  userId: string | null,
): Promise<VideoJoin | null> {
  if (!room || !userId) return null;
  const provider = await videoProvider();
  if (!(await provider.available())) return null;
  const u = await db
    .selectFrom('users')
    .select('full_name')
    .where('id', '=', userId)
    .executeTakeFirst();
  if (!u) return null;
  return provider.joinData({ room, userId, name: u.full_name });
}

/** Creates the room; false when the media server can't be reached (the call still works). */
export async function openRoom(room: string | null): Promise<boolean> {
  if (!room) return false;
  const provider = await videoProvider();
  if (!(await provider.available())) return false;
  try {
    await provider.ensureRoom(room);
    return true;
  } catch {
    return false; // already logged by the provider
  }
}

/** Closes the rooms of ended calls (best effort; never throws). Sets room_closed_at on success. */
export async function closeRooms(calls: { id: string; room_name: string | null }[]): Promise<void> {
  const provider = await videoProvider();
  if (provider.name === 'none') return;
  for (const c of calls) {
    if (!c.room_name) continue;
    try {
      await provider.closeRoom(c.room_name);
      await db
        .updateTable('sos_calls')
        .set({ room_closed_at: sql<Date>`coalesce(room_closed_at, now())` })
        .where('id', '=', c.id)
        .execute();
    } catch (err) {
      logger.warn({ callId: c.id, err: (err as Error).message }, 'sos call room close failed');
    }
  }
}

/** Seconds of media (from both joined, else from answer) up to `end`. */
export const durationSql = sql<number>`case when coalesce(media_started_at, answered_at) is null then null
  else greatest(0, round(extract(epoch from (now() - coalesce(media_started_at, answered_at)))))::int end`;
