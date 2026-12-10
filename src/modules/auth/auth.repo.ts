import { sql, type Kysely } from 'kysely';
import type { DB } from '../../db/types.js';
import type { AdvStatus, UserRole } from '../../lib/jwt.js';

/** A Kysely instance or an open transaction. */
export type Executor = Kysely<DB>;

export type IdentityProvider = 'google' | 'apple' | 'email' | 'phone';
export type OtpPurpose = 'signup' | 'login' | 'verify_phone' | 'change_phone';

/** Everything needed to issue a token and build an AuthResult. */
export interface AuthSubject {
  id: string;
  role: UserRole;
  status: 'active' | 'suspended' | 'deleted';
  fullName: string | null;
  email: string | null;
  emailVerifiedAt: Date | null;
  phoneE164: string | null;
  phoneVerifiedAt: Date | null;
  tokenVersion: number;
  deletionRequestedAt: Date | null;
  advStatus: AdvStatus | null;
  premium: boolean;
}

// ---------------------------------------------------------------------------
// Users and identities
// ---------------------------------------------------------------------------

export async function loadAuthSubject(
  db: Executor,
  userId: string,
): Promise<AuthSubject | undefined> {
  const row = await db
    .selectFrom('users as u')
    .leftJoin('advocate_profiles as a', 'a.user_id', 'u.id')
    .select([
      'u.id',
      'u.role',
      'u.status',
      'u.full_name',
      'u.email',
      'u.email_verified_at',
      'u.phone_e164',
      'u.phone_verified_at',
      'u.token_version',
      'u.deletion_requested_at',
      'a.status as adv_status',
      sql<boolean>`exists (
        select 1 from subscriptions s
        where s.user_id = u.id and s.status in ('active', 'grace')
          and (s.current_period_end is null or s.current_period_end > now())
      )`.as('premium'),
    ])
    .where('u.id', '=', userId)
    .executeTakeFirst();
  if (!row) return undefined;
  return {
    id: row.id,
    role: row.role as UserRole,
    status: row.status as AuthSubject['status'],
    fullName: row.full_name,
    email: row.email,
    emailVerifiedAt: row.email_verified_at,
    phoneE164: row.phone_e164,
    phoneVerifiedAt: row.phone_verified_at,
    tokenVersion: row.token_version,
    deletionRequestedAt: row.deletion_requested_at,
    advStatus: row.role === 'advocate' ? ((row.adv_status ?? 'not_started') as AdvStatus) : null,
    premium: row.premium,
  };
}

export async function findUserIdByPhone(db: Executor, phoneE164: string) {
  return db
    .selectFrom('users')
    .select(['id', 'status'])
    .where('phone_e164', '=', phoneE164)
    .executeTakeFirst();
}

export async function findUserByEmail(db: Executor, email: string) {
  return db
    .selectFrom('users')
    .select(['id', 'status', 'password_hash'])
    .where('email', '=', email)
    .executeTakeFirst();
}

export async function insertUser(
  db: Executor,
  values: {
    role: UserRole;
    fullName?: string | null;
    phoneE164?: string | null;
    phoneVerified?: boolean;
    email?: string | null;
    emailVerified?: boolean;
    passwordHash?: string | null;
  },
): Promise<string> {
  const now = new Date();
  const row = await db
    .insertInto('users')
    .values({
      role: values.role,
      full_name: values.fullName ?? null,
      phone_e164: values.phoneE164 ?? null,
      phone_verified_at: values.phoneVerified ? now : null,
      email: values.email ?? null,
      email_verified_at: values.emailVerified ? now : null,
      password_hash: values.passwordHash ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

/** Per-user rows every account needs: advocate profile (advocates), SOS settings, storage quota. */
export async function createAccountScaffolding(db: Executor, userId: string, role: UserRole) {
  if (role === 'advocate') {
    await db.insertInto('advocate_profiles').values({ user_id: userId }).execute();
  }
  await db.insertInto('sos_settings').values({ user_id: userId }).execute();
  await db.insertInto('storage_usage').values({ user_id: userId }).execute();
}

/** Links cases whose advocate invited this phone number ("Invite client to Advo360"). */
export async function linkInvitedCases(db: Executor, userId: string, phoneE164: string) {
  const result = await db
    .updateTable('cases')
    .set({ client_user_id: userId })
    .where('client_phone', '=', phoneE164)
    .where('client_user_id', 'is', null)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  return Number(result.numUpdatedRows);
}

export async function upsertIdentity(
  db: Executor,
  values: {
    userId: string;
    provider: IdentityProvider;
    providerUid: string;
    email?: string | null;
  },
) {
  await db
    .insertInto('auth_identities')
    .values({
      user_id: values.userId,
      provider: values.provider,
      provider_uid: values.providerUid,
      email: values.email ?? null,
    })
    .onConflict((oc) =>
      oc.columns(['user_id', 'provider']).doUpdateSet({
        provider_uid: values.providerUid,
        email: values.email ?? null,
      }),
    )
    .execute();
}

export async function findUserIdByIdentity(
  db: Executor,
  provider: IdentityProvider,
  providerUid: string,
) {
  const row = await db
    .selectFrom('auth_identities')
    .select('user_id')
    .where('provider', '=', provider)
    .where('provider_uid', '=', providerUid)
    .executeTakeFirst();
  return row?.user_id;
}

export async function listIdentityProviders(
  db: Executor,
  userId: string,
): Promise<IdentityProvider[]> {
  const rows = await db
    .selectFrom('auth_identities')
    .select('provider')
    .where('user_id', '=', userId)
    .orderBy('provider')
    .execute();
  return rows.map((r) => r.provider as IdentityProvider);
}

export async function setVerifiedPhone(db: Executor, userId: string, phoneE164: string) {
  await db
    .updateTable('users')
    .set({ phone_e164: phoneE164, phone_verified_at: new Date() })
    .where('id', '=', userId)
    .execute();
}

export async function setEmailVerified(db: Executor, userId: string, email: string) {
  const result = await db
    .updateTable('users')
    .set({ email_verified_at: new Date() })
    .where('id', '=', userId)
    .where('email', '=', email)
    .executeTakeFirst();
  return Number(result.numUpdatedRows) > 0;
}

export async function setPasswordHash(db: Executor, userId: string, passwordHash: string) {
  await db
    .updateTable('users')
    .set({ password_hash: passwordHash })
    .where('id', '=', userId)
    .execute();
}

export async function bumpTokenVersion(db: Executor, userId: string): Promise<number> {
  const row = await db
    .updateTable('users')
    .set((eb) => ({ token_version: eb('token_version', '+', 1) }))
    .where('id', '=', userId)
    .returning('token_version')
    .executeTakeFirstOrThrow();
  return row.token_version;
}

export async function setDeletionRequested(db: Executor, userId: string, requested: boolean) {
  await db
    .updateTable('users')
    .set({ deletion_requested_at: requested ? new Date() : null })
    .where('id', '=', userId)
    .execute();
}

export async function getAuthState(db: Executor, userId: string) {
  return db
    .selectFrom('users')
    .select(['token_version', 'status'])
    .where('id', '=', userId)
    .executeTakeFirst();
}

// ---------------------------------------------------------------------------
// OTP requests
// ---------------------------------------------------------------------------

export async function insertOtpRequest(
  db: Executor,
  values: {
    id: string;
    phoneE164: string;
    purpose: OtpPurpose;
    userId: string | null;
    codeHash: string;
    expiresAt: Date;
    ip: string | null;
  },
): Promise<void> {
  await db
    .insertInto('otp_requests')
    .values({
      id: values.id,
      phone_e164: values.phoneE164,
      purpose: values.purpose,
      user_id: values.userId,
      code_hash: values.codeHash,
      expires_at: values.expiresAt,
      ip: values.ip,
    })
    .execute();
}

/** A newer code replaces older unused codes for the same phone and purpose. */
export async function expireOpenOtpRequests(db: Executor, phoneE164: string, purpose: OtpPurpose) {
  await db
    .updateTable('otp_requests')
    .set({ expires_at: new Date() })
    .where('phone_e164', '=', phoneE164)
    .where('purpose', '=', purpose)
    .where('consumed_at', 'is', null)
    .where('expires_at', '>', new Date())
    .execute();
}

export async function findOtpRequest(db: Executor, id: string) {
  return db.selectFrom('otp_requests').selectAll().where('id', '=', id).executeTakeFirst();
}

/** Counts one wrong attempt; locks the request at `maxAttempts`. Returns the new count. */
export async function recordFailedOtpAttempt(db: Executor, id: string, maxAttempts: number) {
  const row = await db
    .updateTable('otp_requests')
    .set((eb) => ({
      attempts: eb('attempts', '+', 1),
      locked_at: sql<Date | null>`case when attempts + 1 >= ${maxAttempts} then now() else null end`,
    }))
    .where('id', '=', id)
    .where('consumed_at', 'is', null)
    .where('locked_at', 'is', null)
    .returning('attempts')
    .executeTakeFirst();
  return row?.attempts;
}

/** Marks the request used. False if another request consumed it first (single use). */
export async function consumeOtpRequest(db: Executor, id: string): Promise<boolean> {
  const result = await db
    .updateTable('otp_requests')
    .set({ consumed_at: new Date() })
    .where('id', '=', id)
    .where('consumed_at', 'is', null)
    .where('locked_at', 'is', null)
    .where('expires_at', '>', new Date())
    .executeTakeFirst();
  return Number(result.numUpdatedRows) === 1;
}

// ---------------------------------------------------------------------------
// One-time email tokens
// ---------------------------------------------------------------------------

export async function insertAuthToken(
  db: Executor,
  values: {
    userId: string;
    purpose: 'email_verify' | 'password_reset';
    tokenHash: string;
    email: string;
    expiresAt: Date;
  },
) {
  await db
    .insertInto('auth_tokens')
    .values({
      user_id: values.userId,
      purpose: values.purpose,
      token_hash: values.tokenHash,
      email: values.email,
      expires_at: values.expiresAt,
    })
    .execute();
}

/** Consumes a valid, unused, unexpired token. Returns its user and email, or undefined. */
export async function consumeAuthToken(
  db: Executor,
  tokenHash: string,
  purpose: 'email_verify' | 'password_reset',
) {
  return db
    .updateTable('auth_tokens')
    .set({ used_at: new Date() })
    .where('token_hash', '=', tokenHash)
    .where('purpose', '=', purpose)
    .where('used_at', 'is', null)
    .where('expires_at', '>', new Date())
    .returning(['user_id', 'email'])
    .executeTakeFirst();
}

/** Older unused reset links stop working once a new one is sent. */
export async function expireOpenAuthTokens(
  db: Executor,
  userId: string,
  purpose: 'email_verify' | 'password_reset',
) {
  await db
    .updateTable('auth_tokens')
    .set({ expires_at: new Date() })
    .where('user_id', '=', userId)
    .where('purpose', '=', purpose)
    .where('used_at', 'is', null)
    .where('expires_at', '>', new Date())
    .execute();
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export interface DeviceInfo {
  deviceId: string;
  platform: 'android' | 'ios';
  model?: string | null;
  appVersion?: string | null;
  pushToken?: string | null;
}

export async function insertSession(
  db: Executor,
  values: {
    id: string;
    userId: string;
    device: DeviceInfo;
    refreshHash: string;
    familyId: string;
    expiresAt: Date;
    ip: string | null;
  },
) {
  await db
    .insertInto('sessions')
    .values({
      id: values.id,
      user_id: values.userId,
      device_id: values.device.deviceId,
      platform: values.device.platform,
      model: values.device.model ?? null,
      app_version: values.device.appVersion ?? null,
      push_token: values.device.pushToken ?? null,
      refresh_hash: values.refreshHash,
      family_id: values.familyId,
      expires_at: values.expiresAt,
      ip: values.ip,
    })
    .execute();
}

export async function findSession(db: Executor, id: string) {
  return db.selectFrom('sessions').selectAll().where('id', '=', id).executeTakeFirst();
}

/** Replaces an active session's refresh hash unconditionally (caller is already authenticated). */
export async function setSessionRefresh(
  db: Executor,
  id: string,
  newHash: string,
  expiresAt: Date,
) {
  const result = await db
    .updateTable('sessions')
    .set({ refresh_hash: newHash, expires_at: expiresAt, last_seen_at: new Date() })
    .where('id', '=', id)
    .where('revoked_at', 'is', null)
    .executeTakeFirst();
  return Number(result.numUpdatedRows) === 1;
}

/** Swaps the refresh hash only if it still matches (guards against concurrent rotation). */
export async function rotateSessionRefresh(
  db: Executor,
  id: string,
  oldHash: string,
  newHash: string,
  expiresAt: Date,
): Promise<boolean> {
  const result = await db
    .updateTable('sessions')
    .set({ refresh_hash: newHash, expires_at: expiresAt, last_seen_at: new Date() })
    .where('id', '=', id)
    .where('refresh_hash', '=', oldHash)
    .where('revoked_at', 'is', null)
    .executeTakeFirst();
  return Number(result.numUpdatedRows) === 1;
}

/** Revokes matching active sessions and returns their ids. */
export async function revokeSessions(
  db: Executor,
  where: { userId: string; sessionId?: string; deviceId?: string },
  reason: string,
  options: { clearPushToken?: boolean } = {},
): Promise<string[]> {
  let query = db
    .updateTable('sessions')
    .set({
      revoked_at: new Date(),
      revoke_reason: reason,
      ...(options.clearPushToken ? { push_token: null } : {}),
    })
    .where('user_id', '=', where.userId)
    .where('revoked_at', 'is', null);
  if (where.sessionId) query = query.where('id', '=', where.sessionId);
  if (where.deviceId) query = query.where('device_id', '=', where.deviceId);
  const rows = await query.returning('id').execute();
  return rows.map((r) => r.id);
}

export async function listActiveSessions(db: Executor, userId: string) {
  return db
    .selectFrom('sessions')
    .select(['id', 'device_id', 'platform', 'model', 'app_version', 'last_seen_at', 'created_at'])
    .where('user_id', '=', userId)
    .where('revoked_at', 'is', null)
    .where('expires_at', '>', new Date())
    .orderBy('last_seen_at', 'desc')
    .execute();
}

export async function updateSessionDevice(
  db: Executor,
  userId: string,
  deviceId: string,
  values: {
    platform?: 'android' | 'ios';
    pushToken?: string | null;
    criticalAlertsGranted?: boolean;
    locationPermission?: 'denied' | 'while_in_use' | 'always';
    appVersion?: string;
    model?: string;
  },
) {
  return db
    .updateTable('sessions')
    .set({
      ...(values.platform !== undefined ? { platform: values.platform } : {}),
      ...(values.pushToken !== undefined ? { push_token: values.pushToken } : {}),
      ...(values.criticalAlertsGranted !== undefined
        ? { critical_alerts_granted: values.criticalAlertsGranted }
        : {}),
      ...(values.locationPermission !== undefined
        ? { location_permission: values.locationPermission }
        : {}),
      ...(values.appVersion !== undefined ? { app_version: values.appVersion } : {}),
      ...(values.model !== undefined ? { model: values.model } : {}),
      last_seen_at: new Date(),
    })
    .where('user_id', '=', userId)
    .where('device_id', '=', deviceId)
    .where('revoked_at', 'is', null)
    .returning([
      'id',
      'device_id',
      'platform',
      'model',
      'app_version',
      'push_token',
      'critical_alerts_granted',
      'location_permission',
      'last_seen_at',
    ])
    .executeTakeFirst();
}

/** A push token belongs to one handset: remove it from any other session that still holds it. */
export async function clearPushTokenElsewhere(
  db: Executor,
  pushToken: string,
  keepSessionId: string,
) {
  await db
    .updateTable('sessions')
    .set({ push_token: null })
    .where('push_token', '=', pushToken)
    .where('id', '!=', keepSessionId)
    .execute();
}
