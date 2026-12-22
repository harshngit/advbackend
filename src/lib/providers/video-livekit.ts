import { AccessToken, RoomServiceClient, TrackSource, WebhookReceiver } from 'livekit-server-sdk';
import { VIDEO } from '../../config/video.js';
import { logger } from '../logger.js';
import {
  type VideoEvent,
  type VideoJoin,
  type VideoJoinInput,
  type VideoProvider,
  VideoWebhookError,
} from './video.js';

/**
 * Self-hosted LiveKit (plans/11v-sos-video.md §2). Tokens: one user, one room, publish camera +
 * microphone only, no admin / create / list / record grants, 10 min to connect (LiveKit refreshes
 * the token itself once connected). Health = ListRooms, cached 30 s. Tokens, the API secret and the
 * webhook Authorization header are never logged; SDK errors are logged as { code, status } only.
 */
export interface LivekitOptions {
  url: string;
  apiKey: string;
  apiSecret: string;
}

/** The parts of RoomServiceClient used here (tests pass a fake). */
export interface LivekitRooms {
  listRooms(names?: string[]): Promise<unknown[]>;
  createRoom(opts: {
    name: string;
    maxParticipants: number;
    emptyTimeout: number;
  }): Promise<unknown>;
  deleteRoom(name: string): Promise<void>;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/** Safe error summary for logs (never the request, headers or token). */
export function errInfo(err: unknown): { code?: string; status?: number; message: string } {
  const e = err as { code?: unknown; status?: unknown; message?: unknown };
  return {
    ...(typeof e.code === 'string' && { code: e.code }),
    ...(typeof e.status === 'number' && { status: e.status }),
    message: typeof e.message === 'string' ? e.message.slice(0, 120) : 'error',
  };
}

const isNotFound = (err: unknown) => {
  const e = err as { status?: unknown; code?: unknown; message?: unknown };
  return (
    e.status === 404 ||
    e.code === 'not_found' ||
    (typeof e.message === 'string' && /not.?found|does not exist/i.test(e.message))
  );
};

/** https:// base for the server API from the wss:// URL. */
export const httpUrl = (url: string) => url.replace(/^ws(s?):\/\//i, 'http$1://');

export function createLivekitProvider(
  opts: LivekitOptions,
  rooms: LivekitRooms = new RoomServiceClient(httpUrl(opts.url), opts.apiKey, opts.apiSecret),
): VideoProvider {
  const receiver = new WebhookReceiver(opts.apiKey, opts.apiSecret);
  let health: { ok: boolean; at: number } | null = null;
  let checking: Promise<boolean> | null = null;
  let loggedDown = false;

  async function check(): Promise<boolean> {
    try {
      await withTimeout(rooms.listRooms(), VIDEO.healthTimeoutMs);
      if (loggedDown) logger.info('livekit reachable again');
      loggedDown = false;
      return true;
    } catch (err) {
      if (!loggedDown) logger.warn({ err: errInfo(err) }, 'livekit health check failed');
      loggedDown = true;
      return false;
    }
  }

  return {
    name: 'livekit',
    async available() {
      if (health && Date.now() - health.at < VIDEO.healthCacheSec * 1000) return health.ok;
      checking ??= check().then((ok) => {
        health = { ok, at: Date.now() };
        checking = null;
        return ok;
      });
      return checking;
    },
    async ensureRoom(room) {
      try {
        await withTimeout(
          rooms.createRoom({
            name: room,
            maxParticipants: VIDEO.maxParticipants,
            emptyTimeout: VIDEO.emptyTimeoutSec,
          }),
          VIDEO.apiTimeoutMs,
        );
      } catch (err) {
        health = { ok: false, at: Date.now() };
        logger.warn({ err: errInfo(err) }, 'livekit createRoom failed');
        throw new Error('livekit createRoom failed');
      }
    },
    async joinData(input: VideoJoinInput): Promise<VideoJoin> {
      const at = new AccessToken(opts.apiKey, opts.apiSecret, {
        identity: input.userId,
        ...(input.name && { name: input.name }),
        ttl: VIDEO.tokenTtlSec,
      });
      at.addGrant({
        roomJoin: true,
        room: input.room,
        canPublish: true,
        canSubscribe: true,
        canPublishData: false,
        canPublishSources: [TrackSource.CAMERA, TrackSource.MICROPHONE],
        roomCreate: false,
        roomAdmin: false,
        roomList: false,
        roomRecord: false,
      });
      return { url: opts.url, token: await at.toJwt(), room: input.room };
    },
    async closeRoom(room) {
      try {
        await withTimeout(rooms.deleteRoom(room), VIDEO.apiTimeoutMs);
      } catch (err) {
        if (isNotFound(err)) return;
        logger.warn({ err: errInfo(err) }, 'livekit deleteRoom failed');
        throw new Error('livekit deleteRoom failed');
      }
    },
    async verifyWebhook(rawBody, authorization): Promise<VideoEvent> {
      if (!authorization) throw new VideoWebhookError('missing signature');
      let ev;
      try {
        ev = await receiver.receive(rawBody, authorization);
      } catch {
        throw new VideoWebhookError('bad signature');
      }
      return {
        id: ev.id,
        event: ev.event,
        room: ev.room?.name ?? null,
        identity: ev.participant?.identity ?? null,
      };
    },
  };
}
