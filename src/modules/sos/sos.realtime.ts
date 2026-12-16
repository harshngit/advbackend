import { logger } from '../../lib/logger.js';
import { realtimeServer } from '../../realtime/publish.js';

/**
 * SOS realtime events (plans/11-sos.md §4). Several rooms in one emit: Socket.IO sends each socket
 * the event once even when it is in more than one of the rooms (e.g. the requester in both
 * `sos:<id>` and `user:<id>`). Never throws; a no-op without the gateway.
 */
type Listener = (rooms: string[], event: string, data: unknown) => void;
const listeners = new Set<Listener>();

/** Tests: see every SOS emit (also when the gateway is off). Returns an unsubscribe function. */
export function onSosEmit(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const sosRoom = (incidentId: string) => `sos:${incidentId}`;
export const userRoom = (userId: string) => `user:${userId}`;

export function emitTo(rooms: string[], event: string, data: unknown): void {
  if (rooms.length === 0) return;
  try {
    realtimeServer()?.to(rooms).emit(event, data);
  } catch (err) {
    logger.debug({ err, event }, 'sos realtime emit failed');
  }
  for (const l of listeners) {
    try {
      l(rooms, event, data);
    } catch {
      // test listener errors never break the flow
    }
  }
}

/** True when the user has at least one connected socket (any process). */
export async function isOnline(userId: string): Promise<boolean> {
  const io = realtimeServer();
  if (!io) return false;
  try {
    return (await io.in(userRoom(userId)).fetchSockets()).length > 0;
  } catch {
    return false;
  }
}
