import type { Server } from 'socket.io';
import { logger } from '../lib/logger.js';

/**
 * One helper for every module to push a realtime event (plans/10-realtime.md §3). Uses the
 * Socket.IO server attached in src/realtime/server.ts; through the Redis adapter it reaches sockets
 * on every API process. When realtime is off (tests, scripts, REALTIME_ENABLED=false) it is a
 * no-op. Never throws. Data follows the push privacy rule: ids and short labels only.
 *
 * Rooms: `user:<userId>`, `session:<sessionId>`, `admin:<adminId>`, `sos:<incidentId>`,
 * `chat:<threadId>`.
 */
let io: Server | null = null;

export function setRealtimeServer(server: Server | null): void {
  io = server;
}

export function realtimeServer(): Server | null {
  return io;
}

export function publish(room: string, event: string, data: unknown): void {
  try {
    io?.to(room).emit(event, data);
  } catch (err) {
    logger.debug({ err, room, event }, 'realtime publish failed');
  }
}

/** Sends `session:ended` to each session's sockets, then disconnects them (all processes). */
export function endSessions(sessionIds: string[], code = 'SESSION_ENDED'): void {
  if (!io || sessionIds.length === 0) return;
  try {
    const rooms = sessionIds.map((id) => `session:${id}`);
    io.to(rooms).emit('session:ended', { code });
    io.in(rooms).disconnectSockets(true);
  } catch (err) {
    logger.debug({ err }, 'realtime endSessions failed');
  }
}
