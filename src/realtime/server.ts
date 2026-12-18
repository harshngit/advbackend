import type http from 'node:http';
import { createAdapter } from '@socket.io/redis-adapter';
import { Server, type Socket } from 'socket.io';
import { isAllowedOrigin } from '../app.js';
import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { createRedis, redis } from '../lib/redis.js';
import { adminIpAllowed, resolveAdminToken } from '../middleware/adminAuth.js';
import { resolveAccessToken } from '../middleware/auth.js';
import { registerChatSocket } from '../modules/chat/chat.socket.js';
import { onAdminNotificationCreated } from '../modules/notifications/admin-notify.js';
import { onNotificationCreated } from '../modules/notifications/notify.js';
import { registerSosSocket } from '../modules/sos/sos.socket.js';
import { publish, setRealtimeServer } from './publish.js';
import { canJoin } from './rooms.js';

/**
 * Realtime gateway (plans/10-realtime.md): Socket.IO v4 on the API's own HTTP server, path
 * /v1/realtime. Auth at connect with the access token in `auth.token` (app or admin token):
 *   expired → connect_error data.code TOKEN_EXPIRED; suspended → ACCOUNT_SUSPENDED;
 *   anything else (missing / bad token, deleted user, revoked session) → UNAUTHENTICATED.
 * App sockets join `user:<id>` + `session:<sid>`; admin sockets join `admin:<id>` only.
 * At the token's expiry the server sends `session:expired` and disconnects (refresh, reconnect).
 * Logout / revoke / suspend / delete → `session:ended` + disconnect (src/realtime/publish.ts).
 */
export const REALTIME_PATH = '/v1/realtime';
export const MAX_SOCKETS_PER_USER = 5;
const CONNECTS_PER_IP_PER_MIN = 60;

interface SocketData {
  kind: 'user' | 'admin';
  id: string;
  sessionId: string;
  connectedAt: number;
}

type Rt = Socket;

class ConnectError extends Error {
  data: { code: string };
  constructor(code: string, message: string) {
    super(message);
    this.data = { code };
  }
}

/** Token expiry (seconds) from an already verified JWT. */
function tokenExp(token: string): number | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString());
    return typeof payload.exp === 'number' ? payload.exp : null;
  } catch {
    return null;
  }
}

/** Client IP: the socket address, or the X-Forwarded-For entry added by our TRUST_PROXY hops. */
function clientIp(socket: Socket): string | undefined {
  const xff = socket.handshake.headers['x-forwarded-for'];
  if (env.TRUST_PROXY > 0 && typeof xff === 'string') {
    const parts = xff.split(',').map((p) => p.trim());
    return parts[Math.max(0, parts.length - env.TRUST_PROXY)];
  }
  return socket.handshake.address;
}

function codeOf(err: unknown): string {
  if (err instanceof AppError) {
    if (err.code === 'TOKEN_EXPIRED' || err.code === 'ACCOUNT_SUSPENDED') return err.code;
  }
  return 'UNAUTHENTICATED';
}

async function authenticate(socket: Rt): Promise<void> {
  const token = (socket.handshake.auth as { token?: unknown } | undefined)?.token;
  if (typeof token !== 'string' || token.length === 0) {
    throw new ConnectError('UNAUTHENTICATED', 'Send the access token in auth.token.');
  }
  try {
    const auth = await resolveAccessToken(token);
    socket.data = {
      kind: 'user',
      id: auth.userId,
      sessionId: auth.sessionId,
      connectedAt: Date.now(),
    };
  } catch (appErr) {
    const appCode = codeOf(appErr);
    if (appCode !== 'UNAUTHENTICATED') throw new ConnectError(appCode, 'Not allowed.');
    // Not an app token: maybe an admin token.
    try {
      const admin = await resolveAdminToken(token);
      if (!adminIpAllowed(clientIp(socket)))
        throw new ConnectError('UNAUTHENTICATED', 'Not allowed.');
      socket.data = {
        kind: 'admin',
        id: admin.adminId,
        sessionId: admin.sessionId,
        connectedAt: Date.now(),
      };
    } catch (adminErr) {
      if (adminErr instanceof ConnectError) throw adminErr;
      const code = codeOf(adminErr) === 'TOKEN_EXPIRED' ? 'TOKEN_EXPIRED' : 'UNAUTHENTICATED';
      throw new ConnectError(code, 'Please sign in again.');
    }
  }
  const exp = tokenExp(token);
  if (exp !== null) (socket.data as SocketData & { exp?: number }).exp = exp;
}

async function rateLimited(ip: string | undefined): Promise<boolean> {
  if (!ip) return false;
  try {
    const key = `rt:connect:${ip}:${Math.floor(Date.now() / 60_000)}`;
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, 70);
    return n > CONNECTS_PER_IP_PER_MIN;
  } catch {
    return false; // Redis down: don't block sign-in to realtime
  }
}

export interface RealtimeHandle {
  io: Server;
  close: () => Promise<void>;
}

export function attachRealtime(httpServer: http.Server): RealtimeHandle {
  const io = new Server(httpServer, {
    path: REALTIME_PATH,
    serveClient: false,
    maxHttpBufferSize: 64 * 1024,
    pingInterval: 25_000,
    pingTimeout: 20_000,
    cors: {
      origin: (origin, cb) => cb(null, !origin || isAllowedOrigin(origin)),
    },
  });
  const pub = createRedis('advocatesos:rt-pub');
  const sub = createRedis('advocatesos:rt-sub');
  io.adapter(createAdapter(pub, sub));

  io.use((socket, next) => {
    const run = async () => {
      if (await rateLimited(clientIp(socket))) {
        throw new ConnectError('RATE_LIMITED', 'Too many connections. Try again in a minute.');
      }
      await authenticate(socket as Rt);
    };
    run().then(
      () => next(),
      (err: unknown) =>
        next(
          err instanceof ConnectError ? err : new ConnectError('UNAUTHENTICATED', 'Not allowed.'),
        ),
    );
  });

  io.on('connection', (raw) => {
    const socket = raw as Rt;
    const data = socket.data as SocketData & { exp?: number };

    if (data.kind === 'admin') {
      void socket.join([`admin:${data.id}`, `admin-session:${data.sessionId}`]);
    } else {
      void socket.join([`user:${data.id}`, `session:${data.sessionId}`]);
      void enforceSocketLimit(io, data.id);
    }

    // Token expiry while connected → session:expired, then disconnect.
    if (data.exp) {
      const ms = data.exp * 1000 - Date.now();
      const timer = setTimeout(
        () => {
          socket.emit('session:expired', { code: 'TOKEN_EXPIRED' });
          socket.disconnect(true);
        },
        Math.max(0, ms),
      );
      timer.unref();
      socket.on('disconnect', () => clearTimeout(timer));
    }

    if (data.kind !== 'user') return; // admins: only their own room, no joins

    const join =
      (kind: 'sos' | 'chat', key: 'incidentId' | 'threadId') =>
      async (payload: unknown, ack?: (r: unknown) => void) => {
        const id = (payload as Record<string, unknown> | undefined)?.[key];
        const ok = await canJoin(kind, data.id, id);
        if (ok) await socket.join(`${kind}:${id as string}`);
        if (typeof ack === 'function') ack(ok ? { ok: true } : { ok: false, code: 'NOT_FOUND' });
      };
    const leave =
      (kind: 'sos' | 'chat', key: 'incidentId' | 'threadId') =>
      async (payload: unknown, ack?: (r: unknown) => void) => {
        const id = (payload as Record<string, unknown> | undefined)?.[key];
        if (typeof id === 'string') await socket.leave(`${kind}:${id}`);
        if (typeof ack === 'function') ack({ ok: true });
      };
    socket.on('sos:join', join('sos', 'incidentId'));
    socket.on('sos:leave', leave('sos', 'incidentId'));
    socket.on('chat:join', join('chat', 'threadId'));
    socket.on('chat:leave', leave('chat', 'threadId'));
    registerSosSocket(socket, data.id);
    registerChatSocket(socket, data.id);
  });

  setRealtimeServer(io);
  logger.info({ path: REALTIME_PATH }, 'realtime gateway attached');

  return {
    io,
    /**
     * Shutdown in order, awaiting each step: (1) the sockets, the engine and the HTTP server;
     * (2) the Redis adapter (it unsubscribes, so Redis must still be open); (3) the Redis
     * clients with QUIT, which waits for replies already in flight. Dropping the connections
     * first made pending adapter commands reject with "Connection is closed".
     */
    close: async () => {
      setRealtimeServer(null);
      io.local.disconnectSockets(true);
      await new Promise<void>((resolve) => io.close(() => resolve()));
      const adapter = io.of('/').adapter as unknown as { close?: () => unknown };
      await Promise.resolve()
        .then(() => adapter.close?.())
        .catch(() => undefined);
      await Promise.allSettled([pub.quit(), sub.quit()]);
    },
  };
}

/** Max 5 sockets per user: the oldest are disconnected (all processes, via the adapter). */
async function enforceSocketLimit(io: Server, userId: string) {
  try {
    const sockets = await io.in(`user:${userId}`).fetchSockets();
    if (sockets.length <= MAX_SOCKETS_PER_USER) return;
    const oldest = [...sockets]
      .sort((a, b) => (a.data as SocketData).connectedAt - (b.data as SocketData).connectedAt)
      .slice(0, sockets.length - MAX_SOCKETS_PER_USER);
    for (const s of oldest) {
      s.emit('session:ended', { code: 'TOO_MANY_CONNECTIONS' });
      s.disconnect(true);
    }
  } catch (err) {
    logger.debug({ err }, 'realtime socket limit check failed');
  }
}

// Module 9 hooks → realtime events (registered once, at import).
onNotificationCreated((n) =>
  publish(`user:${n.userId}`, 'notification:new', {
    notificationId: n.notificationId,
    type: n.type,
    title: n.title,
    body: n.body,
    deepLink: n.deepLink,
  }),
);
onAdminNotificationCreated((n) =>
  publish(`admin:${n.adminId}`, 'admin:notification:new', {
    notificationId: n.notificationId,
    type: n.type,
    title: n.title,
    body: n.body,
    data: n.data,
  }),
);
