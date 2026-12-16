import { db } from '../../db/kysely.js';
import { ACCESS_TOKEN_TTL_SEC } from '../../lib/jwt.js';
import type { AdvStatus } from '../../lib/jwt.js';
import { redis } from '../../lib/redis.js';
import { endSessions } from '../../realtime/publish.js';
import * as repo from './auth.repo.js';

/**
 * Per-request revocation checks for 15-minute access tokens (spec §4 "Enforcement"):
 *  - users.token_version + status, cached in Redis; a token carrying an older `tv` is rejected;
 *  - the advocate verification status, so a change (submit, approve, suspend…) applies to the
 *    role/verification gate at once instead of when the access token is next refreshed;
 *  - revoked session ids, kept for one access-token lifetime, so signing a device out takes effect
 *    immediately rather than when its access token expires.
 */

const STATE_TTL_SEC = 300;
const stateKey = (userId: string) => `auth:state:${userId}`;
const revokedKey = (sessionId: string) => `auth:revoked-sid:${sessionId}`;

export interface CachedAuthState {
  tv: number;
  status: string;
  /** null for non-advocates. Absent in entries cached by older code. */
  advStatus?: AdvStatus | null;
}

export async function getAuthState(userId: string): Promise<CachedAuthState | null> {
  const cached = await redis.get(stateKey(userId));
  if (cached) return JSON.parse(cached) as CachedAuthState;

  const row = await repo.getAuthState(db, userId);
  if (!row) return null;
  const state: CachedAuthState = {
    tv: row.token_version,
    status: row.status,
    advStatus: row.role === 'advocate' ? ((row.adv_status ?? 'not_started') as AdvStatus) : null,
  };
  await redis.set(stateKey(userId), JSON.stringify(state), 'EX', STATE_TTL_SEC);
  return state;
}

/** Call after changing users.token_version, users.status or advocate_profiles.status. */
export async function refreshAuthState(userId: string): Promise<void> {
  await redis.del(stateKey(userId));
}

export async function markSessionsRevoked(sessionIds: string[]): Promise<void> {
  if (sessionIds.length === 0) return;
  // Realtime: `session:ended` + disconnect for those devices (logout, revoke, suspend, delete).
  endSessions(sessionIds);
  const pipeline = redis.pipeline();
  for (const id of sessionIds) pipeline.set(revokedKey(id), '1', 'EX', ACCESS_TOKEN_TTL_SEC + 60);
  await pipeline.exec();
}

export async function isSessionRevoked(sessionId: string): Promise<boolean> {
  return (await redis.exists(revokedKey(sessionId))) === 1;
}
