/**
 * SOS video calls (plans/11v-sos-video.md). Self-hosted LiveKit; the backend only issues join tokens,
 * creates / closes rooms and listens to LiveKit webhooks. Nothing is recorded. Change values here only.
 */
export const VIDEO = {
  /** Join token lifetime. Only the first connect needs it; LiveKit refreshes tokens itself after. */
  tokenTtlSec: 600,
  /** LiveKit health (ListRooms) is cached this long in memory. */
  healthCacheSec: 30,
  healthTimeoutMs: 2000,
  /** Timeout for CreateRoom / DeleteRoom calls. */
  apiTimeoutMs: 4000,
  /** An answered call where nobody joined the media room within this → ended `join_failed`. */
  joinTimeoutSec: 60,
  /** Room settings (also enforced by the server config). */
  maxParticipants: 2,
  emptyTimeoutSec: 120,
  /** Webhook event ids are remembered this long (dedupe). */
  webhookDedupeSec: 24 * 60 * 60,
} as const;

/** Room name for a call: `sos_<incidentId>_<callId>`. */
export const roomNameFor = (incidentId: string, callId: string) => `sos_${incidentId}_${callId}`;
