import { env } from '../../config/env.js';
import { logger } from '../logger.js';

/**
 * Video provider for SOS calls (plans/11-sos.md "Video provider plug-in guide"). The backend only
 * runs the call CONTROL layer (ringing / answer / decline / end, who may call whom); audio and
 * video go app-to-provider. No media is ever recorded or stored here.
 *
 * A provider has ONE method: given a call and the user joining it, return what that user's app
 * needs to join (e.g. `{ room, token, url }`). `none` returns null and the app hides video.
 */
export interface VideoJoinInput {
  callId: string;
  incidentId: string;
  userId: string;
  /** Both participants (caller first). */
  participants: string[];
}

export interface VideoProvider {
  readonly name: string;
  /** false → responses carry `videoAvailable: false` and providerData null. */
  readonly available: boolean;
  joinData(input: VideoJoinInput): Promise<Record<string, unknown> | null>;
}

export const noneVideoProvider: VideoProvider = {
  name: 'none',
  available: false,
  joinData: async () => null,
};

/** Registered providers by VIDEO_PROVIDER value. Add `livekit: livekitProvider` etc. here. */
const PROVIDERS: Record<string, () => VideoProvider> = {
  none: () => noneVideoProvider,
};

let current: VideoProvider | null = null;

export function videoProvider(): VideoProvider {
  if (current) return current;
  const wanted = (env.VIDEO_PROVIDER ?? 'none').toLowerCase();
  const make = PROVIDERS[wanted];
  if (!make) {
    logger.warn({ VIDEO_PROVIDER: wanted }, 'unknown VIDEO_PROVIDER: using none (no video)');
  }
  current = (make ?? PROVIDERS.none!)();
  return current;
}

/** Tests only. */
export function setVideoProviderForTests(provider: VideoProvider | null): void {
  current = provider;
}
