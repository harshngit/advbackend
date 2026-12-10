import { db } from '../../db/kysely.js';
import { ACCESS_TOKEN_TTL_SEC } from '../../lib/jwt.js';
import { redis } from '../../lib/redis.js';
import * as repo from './auth.repo.js';

/**
 * Per-request revocation checks for 15-minute access tokens (spec §4 "Enforcement"):
 *  - users.token_version + status, cached in Redis; a token carrying an older `tv` is rejected;
 *  - revoked session ids, kept for one access-token lifetime, so signing a device out takes effect
 *    immediately rather than when its access token expires.
 */

const STATE_TTL_SEC = 300;
const stateKey = (userId: string) => `auth:state:${userId}`;
const revokedKey = (sessionId: string) => `auth:revoked-sid:${sessionId}`;

export interface CachedAuthState {
  tv: number;
  status: string;
}

export async function getAuthState(userId: string): Promise<CachedAuthState | null> {
  const cached = await redis.get(stateKey(userId));
  if (cached) return JSON.parse(cached) as CachedAuthState;

  const row = await repo.getAuthState(db, userId);
  if (!row) return null;
  const state = { tv: row.token_version, status: row.status };
  await redis.set(stateKey(userId), JSON.stringify(state), 'EX', STATE_TTL_SEC);
  return state;
}

/** Call after changing users.token_version or users.status. */
export async function refreshAuthState(userId: string): Promise<void> {
  await redis.del(stateKey(userId));
}

export async function markSessionsRevoked(sessionIds: string[]): Promise<void> {
  if (sessionIds.length === 0) return;
  const pipeline = redis.pipeline();
  for (const id of sessionIds) pipeline.set(revokedKey(id), '1', 'EX', ACCESS_TOKEN_TTL_SEC + 60);
  await pipeline.exec();
}

export async function isSessionRevoked(sessionId: string): Promise<boolean> {
  return (await redis.exists(revokedKey(sessionId))) === 1;
}
