import { db } from '../../db/kysely.js';
import { closeForLeavingClient } from '../open-requests/open-requests.refunds.js';
import { hexEquals, randomToken, sha256Hex } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { ACCESS_TOKEN_TTL_SEC, signAccessToken, type AdvStatus } from '../../lib/jwt.js';
import { logger } from '../../lib/logger.js';
import { uuidv7 } from '../../lib/uuid.js';
import { markSessionsRevoked, refreshAuthState } from './auth.cache.js';
import { avatarUrlFor } from '../files/files.service.js';
import * as repo from './auth.repo.js';
import type { AuthSubject, DeviceInfo, Executor } from './auth.repo.js';

const REFRESH_TTL_MS = 60 * 24 * 60 * 60 * 1000; // 60-day sliding expiry
const REFRESH_TOKEN = /^rt_([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/;

export type NextStep = 'enrolment' | 'permissions' | 'home';

export interface AuthResult {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  isNewUser: boolean;
  next: NextStep;
  user: {
    id: string;
    role: 'client' | 'advocate';
    fullName: string | null;
    email: string | null;
    emailVerified: boolean;
    phone: string | null;
    phoneVerified: boolean;
    advocateStatus: AdvStatus | null;
    premium: boolean;
    /** Always null until the uploads module adds avatars. */
    avatarUrl: string | null;
    languages: string[];
    city: string | null;
    /** Advocate "About" text (advocate_profiles.bio); always null for clients. */
    bio: string | null;
  };
}

export interface RequestMeta {
  ip: string | null;
}

/**
 * Where the app should go next: a fresh sign-up goes to enrolment (new advocate) or the
 * permissions screen; logins go home. (Phone OTP verification has been removed.)
 */
export function nextStep(subject: AuthSubject, signupFlow: boolean): NextStep {
  if (!signupFlow) return 'home';
  return subject.role === 'advocate' && subject.advStatus === 'not_started'
    ? 'enrolment'
    : 'permissions';
}

/** Refuses sign-in for suspended or purged accounts. */
export function assertCanSignIn(subject: AuthSubject | undefined): asserts subject is AuthSubject {
  if (!subject || subject.status === 'deleted') throw AppError.unauthenticated();
  if (subject.status === 'suspended') {
    throw AppError.forbidden('This account has been suspended.', 'ACCOUNT_SUSPENDED');
  }
}

function newRefreshToken(sessionId: string): { token: string; hash: string } {
  const token = `rt_${sessionId}.${randomToken(32)}`;
  return { token, hash: sha256Hex(token) };
}

export function accessClaimsFor(subject: AuthSubject, sessionId: string) {
  return {
    sub: subject.id,
    role: subject.role,
    advStatus: subject.advStatus,
    premium: subject.premium,
    sid: sessionId,
    tv: subject.tokenVersion,
  };
}

/**
 * Creates a session for a device. A new sign-in on the same device replaces that device's
 * previous session; the push token moves with it.
 */
export async function createSession(
  trx: Executor,
  userId: string,
  device: DeviceInfo,
  meta: RequestMeta,
): Promise<{ sessionId: string; refreshToken: string; replacedSessionIds: string[] }> {
  const replacedSessionIds = await repo.revokeSessions(
    trx,
    { userId, deviceId: device.deviceId },
    'replaced_by_new_login',
  );
  const sessionId = uuidv7();
  const { token, hash } = newRefreshToken(sessionId);
  await repo.insertSession(trx, {
    id: sessionId,
    userId,
    device,
    refreshHash: hash,
    familyId: sessionId,
    expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
    ip: meta.ip,
  });
  if (device.pushToken) await repo.clearPushTokenElsewhere(trx, device.pushToken, sessionId);
  return { sessionId, refreshToken: token, replacedSessionIds };
}

/** Issues a new refresh token for an existing session the caller is authenticated on. */
export async function reissueRefreshToken(trx: Executor, sessionId: string): Promise<string> {
  const { token, hash } = newRefreshToken(sessionId);
  const ok = await repo.setSessionRefresh(
    trx,
    sessionId,
    hash,
    new Date(Date.now() + REFRESH_TTL_MS),
  );
  if (!ok) throw sessionEnded();
  return token;
}

/** Builds the AuthResult for a freshly created session. Call after the transaction commits. */
export async function buildAuthResult(
  userId: string,
  session: { sessionId: string; refreshToken: string; replacedSessionIds?: string[] },
  options: { isNewUser: boolean; signupFlow: boolean },
): Promise<AuthResult> {
  if (session.replacedSessionIds?.length) await markSessionsRevoked(session.replacedSessionIds);
  const subject = await repo.loadAuthSubject(db, userId);
  if (!subject) throw AppError.unauthenticated();
  return {
    accessToken: await signAccessToken(accessClaimsFor(subject, session.sessionId)),
    refreshToken: session.refreshToken,
    expiresIn: ACCESS_TOKEN_TTL_SEC,
    isNewUser: options.isNewUser,
    next: nextStep(subject, options.signupFlow || options.isNewUser),
    user: await toAuthUser(subject),
  };
}

/** The user object shared by every AuthResult and GET/PATCH /v1/me. */
export async function toAuthUser(subject: AuthSubject): Promise<AuthResult['user']> {
  return {
    id: subject.id,
    role: subject.role,
    fullName: subject.fullName,
    email: subject.email,
    emailVerified: subject.emailVerifiedAt !== null,
    phone: subject.phoneE164,
    phoneVerified: subject.phoneVerifiedAt !== null,
    advocateStatus: subject.advStatus,
    premium: subject.premium,
    avatarUrl: await avatarUrlFor(subject.avatarFileId),
    languages: subject.languages,
    city: subject.city,
    bio: subject.bio,
  };
}

/** Parses `rt_<sessionId>.<secret>` and loads the session it names. */
async function loadSessionForToken(refreshToken: string) {
  const match = REFRESH_TOKEN.exec(refreshToken);
  if (!match) return undefined;
  const session = await repo.findSession(db, match[1] as string);
  return session ? { session, hash: sha256Hex(refreshToken) } : undefined;
}

const sessionEnded = () =>
  AppError.unauthenticated('Your session has ended. Please sign in again.');

/**
 * Rotates a refresh token (spec §3): the presented token dies and a new one is returned.
 * Presenting an already-rotated token is treated as theft: the whole family (this device's
 * session) is revoked, so both the attacker's and the victim's tokens stop working.
 */
export async function refresh(
  refreshToken: string,
): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> {
  const found = await loadSessionForToken(refreshToken);
  if (!found) throw sessionEnded();
  const { session, hash } = found;

  if (session.revoked_at || session.expires_at <= new Date()) throw sessionEnded();

  if (!hexEquals(session.refresh_hash, hash)) {
    const revoked = await repo.revokeSessions(
      db,
      { userId: session.user_id, sessionId: session.id },
      'refresh_token_reuse',
    );
    await markSessionsRevoked(revoked);
    logger.warn({ sessionId: session.id, userId: session.user_id }, 'refresh token reuse detected');
    throw sessionEnded();
  }

  const subject = await repo.loadAuthSubject(db, session.user_id);
  assertCanSignIn(subject);

  const next = newRefreshToken(session.id);
  const rotated = await repo.rotateSessionRefresh(
    db,
    session.id,
    hash,
    next.hash,
    new Date(Date.now() + REFRESH_TTL_MS),
  );
  // Lost a race with a concurrent refresh of the same token: same treatment as reuse.
  if (!rotated) throw sessionEnded();

  return {
    accessToken: await signAccessToken(accessClaimsFor(subject, session.id)),
    refreshToken: next.token,
    expiresIn: ACCESS_TOKEN_TTL_SEC,
  };
}

/**
 * Validates a refresh token WITHOUT rotating it. Used only by the SOS exemption
 * (X-Refresh-Token on POST /v1/sos when the access token has expired).
 */
export async function subjectFromRefreshToken(
  refreshToken: string,
): Promise<{ subject: AuthSubject; sessionId: string } | undefined> {
  const found = await loadSessionForToken(refreshToken);
  if (!found) return undefined;
  const { session, hash } = found;
  if (session.revoked_at || session.expires_at <= new Date()) return undefined;
  if (!hexEquals(session.refresh_hash, hash)) return undefined;
  const subject = await repo.loadAuthSubject(db, session.user_id);
  if (!subject || subject.status !== 'active') return undefined;
  return { subject, sessionId: session.id };
}

/** Signs this device out and drops its push token. Unknown or dead tokens are a no-op. */
export async function logout(refreshToken: string): Promise<void> {
  const found = await loadSessionForToken(refreshToken);
  if (!found || !hexEquals(found.session.refresh_hash, found.hash)) return;
  const revoked = await repo.revokeSessions(
    db,
    { userId: found.session.user_id, sessionId: found.session.id },
    'logout',
    { clearPushToken: true },
  );
  await markSessionsRevoked(revoked);
}

export async function listSessions(userId: string, currentSessionId: string) {
  const rows = await repo.listActiveSessions(db, userId);
  return rows.map((r) => ({
    id: r.id,
    deviceId: r.device_id,
    platform: r.platform,
    model: r.model,
    appVersion: r.app_version,
    lastSeenAt: r.last_seen_at.toISOString(),
    createdAt: r.created_at.toISOString(),
    current: r.id === currentSessionId,
  }));
}

export async function revokeSession(userId: string, sessionId: string): Promise<void> {
  const revoked = await repo.revokeSessions(db, { userId, sessionId }, 'signed_out_remotely', {
    clearPushToken: true,
  });
  if (revoked.length === 0) throw AppError.notFound('Session not found.');
  await markSessionsRevoked(revoked);
}

/**
 * Ends every session and invalidates all outstanding access tokens (password reset, account
 * deletion, suspension).
 */
export async function revokeAllSessions(trx: Executor, userId: string, reason: string) {
  const revoked = await repo.revokeSessions(trx, { userId }, reason, { clearPushToken: true });
  await repo.bumpTokenVersion(trx, userId);
  return revoked;
}

/** Run after the transaction that called revokeAllSessions commits. */
export async function afterRevokeAll(userId: string, revokedSessionIds: string[]) {
  await markSessionsRevoked(revokedSessionIds);
  await refreshAuthState(userId);
}

/** DELETE /v1/me: 30-day grace (signing in again cancels it), then a purge job removes the data. */
export async function requestAccountDeletion(userId: string, reason: string | undefined) {
  const revoked = await db.transaction().execute(async (trx) => {
    await repo.setDeletionRequested(trx, userId, true);
    return revokeAllSessions(trx, userId, 'account_deletion');
  });
  await afterRevokeAll(userId, revoked);
  // Module 15d: the client's open requests close; advocates they never wrote to get credits back.
  await closeForLeavingClient(userId).catch((err: unknown) =>
    logger.error({ err, userId }, 'closing open requests failed'),
  );
  logger.info({ userId, reason }, 'account deletion requested');
}

/** PUT /v1/me/devices/:deviceId */
export async function updateDevice(
  userId: string,
  deviceId: string,
  values: Parameters<typeof repo.updateSessionDevice>[3],
) {
  const row = await db.transaction().execute(async (trx) => {
    const updated = await repo.updateSessionDevice(trx, userId, deviceId, values);
    if (updated?.push_token)
      await repo.clearPushTokenElsewhere(trx, updated.push_token, updated.id);
    return updated;
  });
  if (!row) throw AppError.notFound('No active session for this device.');
  return {
    sessionId: row.id,
    deviceId: row.device_id,
    platform: row.platform,
    model: row.model,
    appVersion: row.app_version,
    hasPushToken: row.push_token !== null,
    criticalAlertsGranted: row.critical_alerts_granted,
    locationPermission: row.location_permission,
    lastSeenAt: row.last_seen_at.toISOString(),
  };
}
