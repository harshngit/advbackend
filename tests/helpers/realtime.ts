import type http from 'node:http';
import type { Socket as ClientSocket } from 'socket.io-client';
import type { RealtimeHandle } from '../../src/realtime/server.js';

/**
 * Test teardown for a realtime server, in order and awaiting each step: the test's client sockets
 * (and their server-side disconnects), then the gateway (sockets → engine → HTTP server → Redis
 * adapter → Redis clients, see `RealtimeHandle.close`), then the HTTP server if still listening.
 */
export async function stopRealtime(
  rt: RealtimeHandle,
  server: http.Server,
  clients: ClientSocket[] = [],
): Promise<void> {
  for (const c of clients.splice(0)) c.disconnect();
  // Let the server see the disconnects (room leaves go through the Redis adapter).
  for (let i = 0; i < 50 && rt.io.of('/').sockets.size > 0; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  await rt.close();
  if (server.listening) await new Promise<void>((r) => server.close(() => r()));
}
