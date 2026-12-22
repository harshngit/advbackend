import { env } from '../../config/env.js';
import { logger } from '../logger.js';

/**
 * Video provider for SOS calls (plans/11v-sos-video.md). The backend runs the call CONTROL layer
 * (ringing / answer / decline / end, who may call whom) and hands the two people of an answered call
 * a join token each; audio and video go app ↔ media server. No media is ever recorded or stored.
 *
 * `none` (default): no rooms, no tokens, `videoAvailable: false`.
 * `livekit`: self-hosted LiveKit (video-livekit.ts); needs LIVEKIT_URL, LIVEKIT_API_KEY and
 * LIVEKIT_API_SECRET, else `none` with a startup warning.
 */
export interface VideoJoin {
  /** wss:// URL the app connects to. */
  url: string;
  /** Join token for this user and room only (short-lived). Never logged. */
  token: string;
  room: string;
}

export interface VideoJoinInput {
  room: string;
  userId: string;
  name?: string | null;
}

/** A verified media-server webhook event, reduced to what the call flow uses. */
export interface VideoEvent {
  id: string;
  event: string;
  room: string | null;
  identity: string | null;
}

export interface VideoProvider {
  readonly name: string;
  /** Cached health. false → `videoAvailable: false` and no tokens. */
  available(): Promise<boolean>;
  /** Creates the room (2 people max). Throws when the media server can't be reached. */
  ensureRoom(room: string): Promise<void>;
  /** Join data for one user, or null (no video). */
  joinData(input: VideoJoinInput): Promise<VideoJoin | null>;
  /** Deletes the room (disconnects everyone). A missing room is fine. Throws on other errors. */
  closeRoom(room: string): Promise<void>;
  /** Checks the webhook signature; throws on a missing / bad one. */
  verifyWebhook(rawBody: string, authorization: string | undefined): Promise<VideoEvent>;
}

export class VideoWebhookError extends Error {}

export const noneVideoProvider: VideoProvider = {
  name: 'none',
  available: async () => false,
  ensureRoom: async () => undefined,
  joinData: async () => null,
  closeRoom: async () => undefined,
  verifyWebhook: async () => {
    throw new VideoWebhookError('video provider is none');
  },
};

let current: VideoProvider | null = null;
let pending: Promise<VideoProvider> | null = null;

type VideoEnv = Pick<
  typeof env,
  'VIDEO_PROVIDER' | 'LIVEKIT_URL' | 'LIVEKIT_API_KEY' | 'LIVEKIT_API_SECRET'
>;

/** Picks the provider from config (exported for tests). */
export async function resolveVideoProvider(cfg: VideoEnv = env): Promise<VideoProvider> {
  const wanted = (cfg.VIDEO_PROVIDER ?? 'none').toLowerCase();
  if (wanted === 'none') return noneVideoProvider;
  if (wanted === 'livekit') {
    const { LIVEKIT_URL: url, LIVEKIT_API_KEY: key, LIVEKIT_API_SECRET: secret } = cfg;
    if (!url || !key || !secret) {
      logger.warn(
        'VIDEO_PROVIDER=livekit needs LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET: using none',
      );
      return noneVideoProvider;
    }
    const { createLivekitProvider } = await import('./video-livekit.js');
    return createLivekitProvider({ url, apiKey: key, apiSecret: secret });
  }
  logger.warn({ VIDEO_PROVIDER: wanted }, 'unknown VIDEO_PROVIDER: using none (no video)');
  return noneVideoProvider;
}

/** The configured provider (resolved once). */
export async function videoProvider(): Promise<VideoProvider> {
  if (current) return current;
  pending ??= resolveVideoProvider().then((p) => (current = p));
  return pending;
}

/** Tests only. null → resolve from env again. */
export function setVideoProviderForTests(provider: VideoProvider | null): void {
  current = provider;
  pending = null;
}
