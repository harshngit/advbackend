import { db } from '../../db/kysely.js';
import { decrypt, encrypt, hexEquals, randomToken, sha256Hex } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import {
  ACCESS_TOKEN_TTL_SEC,
  ADMIN_MFA_TOKEN_TTL_SEC,
  signAdminAccessToken,
  signAdminMfaToken,
  verifyAdminMfaToken,
  type AdminRole,
} from '../../lib/jwt.js';
import { logger } from '../../lib/logger.js';
import {
  hashPassword,
  isBreachedPassword,
  verifyAgainstDummy,
  verifyPassword,
} from '../../lib/password.js';
import { enforce } from '../../lib/rateLimit.js';
import { redis } from '../../lib/redis.js';
import { generateTotpSecret, otpauthUri, verifyTotp } from '../../lib/totp.js';
import { uuidv7 } from '../../lib/uuid.js';
import { ADMIN_IDLE_TIMEOUT_MS } from '../../middleware/adminAuth.js';
import { insertAudit } from '../audit/audit.repo.js';
import { isUniqueViolation } from '../auth/auth.errors.js';
import * as repo from './admin-auth.repo.js';
import type { CreateAdminBody, UpdateAdminRolesBody } from './admin-auth.schemas.js';

export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_MS = 15 * 60 * 1000;
/** Absolute admin session length; the idle timeout (30 min) usually ends it first. */
export const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const TOTP_ISSUER = 'Advo360 Admin';
const REFRESH_TOKEN = /^art_([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/;

export interface AdminMeta {
  ip: string | null;
  userAgent: string | null;
}

export interface AdminView {
  id: string;
  email: string;
  name: string;
  roles: AdminRole[];
  status: string;
  mfaEnabled: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

export function toAdminView(
  row: NonNullable<Awaited<ReturnType<typeof repo.findAdminById>>>,
): AdminView {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    roles: row.roles as AdminRole[],
    status: row.status,
    mfaEnabled: row.mfa_enabled_at !== null,
    lastLoginAt: row.last_login_at ? new Date(row.last_login_at).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

const invalidCredentials = () =>
  new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
const invalidCode = () =>
  new AppError(
    401,
    'MFA_CODE_INVALID',
    'The code is wrong or has expired. Enter the current code.',
  );
const lockedError = (until: Date) =>
  AppError.rateLimited(
    Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000)),
    'Too many failed attempts. Try again in 15 minutes.',
  );

function assertNotLocked(admin: { locked_until: Date | null }) {
  if (admin.locked_until && new Date(admin.locked_until) > new Date()) {
    throw lockedError(new Date(admin.locked_until));
  }
}

async function failure(adminId: string, meta: AdminMeta, step: 'password' | 'mfa'): Promise<void> {
  const locked = await repo.registerFailure(db, adminId, MAX_FAILED_ATTEMPTS, LOCK_MS);
  await insertAudit(db, {
    actorType: 'admin',
    actorId: adminId,
    action: 'admin.login_failed',
    targetType: 'admin',
    targetId: adminId,
    ip: meta.ip,
    meta: { step, locked },
  });
}

// ---------------------------------------------------------------------------------------------
// Login: password → mfaToken → (MFA setup on first login) → TOTP code → tokens

export interface LoginStep {
  mfaToken: string;
  mfaSetupRequired: boolean;
  expiresIn: number;
}

/** Step 1: email + password. Unknown, disabled and wrong all give the same 401. */
/**
 * Two-step verification (TOTP) for admins. OFF for now by decision (14 Dec 2026): login returns
 * tokens right after the password. The TOTP code (setupMfa / verifyMfa, the mfa/* routes) is kept
 * for later; to turn it on, set this to true and uncomment the mfa routes in admin.routes.ts.
 */
export const ADMIN_MFA_REQUIRED = false;

export async function login(
  email: string,
  password: string,
  meta: AdminMeta,
): Promise<AdminAuthResult | LoginStep> {
  const admin = await repo.findAdminByEmail(db, email);
  if (!admin || !admin.password_hash || admin.status !== 'active') {
    await verifyAgainstDummy(password);
    throw invalidCredentials();
  }
  assertNotLocked(admin);
  if (!(await verifyPassword(admin.password_hash, password))) {
    await failure(admin.id, meta, 'password');
    throw invalidCredentials();
  }
  if (!ADMIN_MFA_REQUIRED) return startSession(admin.id, meta, { mfaSetup: false });
  return {
    mfaToken: await signAdminMfaToken(admin.id, admin.token_version),
    mfaSetupRequired: admin.mfa_enabled_at === null,
    expiresIn: ADMIN_MFA_TOKEN_TTL_SEC,
  };
}

async function adminFromMfaToken(mfaToken: string) {
  const { adminId, tv } = await verifyAdminMfaToken(mfaToken);
  const admin = await repo.findAdminById(db, adminId);
  if (!admin || admin.status !== 'active' || admin.token_version !== tv) {
    throw AppError.unauthenticated('Please sign in again.');
  }
  assertNotLocked(admin);
  return admin;
}

/**
 * Step 2a (first login only): a new TOTP secret for the authenticator app. Can be called again
 * until a code is verified (e.g. the QR code was lost); after that → 409 MFA_ALREADY_ENABLED.
 */
export async function setupMfa(mfaToken: string): Promise<{ secret: string; otpauthUri: string }> {
  const admin = await adminFromMfaToken(mfaToken);
  if (admin.mfa_enabled_at !== null) {
    throw AppError.conflict(
      'MFA_ALREADY_ENABLED',
      'Two-step verification is already set up. Enter the code from your authenticator app.',
    );
  }
  const secret = generateTotpSecret();
  await repo.updateAdmin(db, admin.id, { mfa_secret: encrypt(secret) });
  return { secret, otpauthUri: otpauthUri(secret, admin.email, TOTP_ISSUER) };
}

export interface AdminAuthResult {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  admin: AdminView;
}

function newRefreshToken(sessionId: string) {
  const token = `art_${sessionId}.${randomToken(32)}`;
  return { token, hash: sha256Hex(token) };
}

/** Step 2b: the 6-digit code. A code works once (replays are refused). */
export async function verifyMfa(
  mfaToken: string,
  code: string,
  meta: AdminMeta,
): Promise<AdminAuthResult> {
  const admin = await adminFromMfaToken(mfaToken);
  if (!admin.mfa_secret) {
    throw AppError.conflict(
      'MFA_SETUP_REQUIRED',
      'Set up two-step verification first (POST /v1/admin/auth/mfa/setup).',
    );
  }
  const step = verifyTotp(decrypt(admin.mfa_secret), code);
  const fresh =
    step !== null &&
    (await redis.set(`admin-totp:${admin.id}:${step}`, '1', 'EX', 120, 'NX')) === 'OK';
  if (!fresh) {
    await failure(admin.id, meta, 'mfa');
    throw invalidCode();
  }

  return startSession(admin.id, meta, { mfaSetup: admin.mfa_enabled_at === null });
}

/** A new admin session after a successful sign-in: tokens, failures reset, audited. */
async function startSession(
  adminId: string,
  meta: AdminMeta,
  options: { mfaSetup: boolean },
): Promise<AdminAuthResult> {
  const firstSetup = options.mfaSetup;
  const admin = { id: adminId };
  const sessionId = uuidv7();
  const refresh = newRefreshToken(sessionId);
  await db.transaction().execute(async (trx) => {
    await repo.updateAdmin(trx, admin.id, {
      failed_logins: 0,
      locked_until: null,
      last_login_at: new Date(),
      ...(firstSetup ? { mfa_enabled_at: new Date() } : {}),
    });
    await repo.insertAdminSession(trx, {
      id: sessionId,
      adminId: admin.id,
      refreshHash: refresh.hash,
      expiresAt: new Date(Date.now() + ADMIN_SESSION_TTL_MS),
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    const base = {
      actorType: 'admin' as const,
      actorId: admin.id,
      targetType: 'admin',
      targetId: admin.id,
      ip: meta.ip,
    };
    await insertAudit(trx, ...(firstSetup ? [{ ...base, action: 'admin.mfa_setup' }] : []), {
      ...base,
      action: 'admin.login',
      meta: { sessionId },
    });
  });

  const fresh_ = await repo.findAdminById(db, admin.id);
  if (!fresh_) throw AppError.unauthenticated();
  return {
    accessToken: await signAdminAccessToken({
      sub: admin.id,
      roles: fresh_.roles as AdminRole[],
      sid: sessionId,
      tv: fresh_.token_version,
    }),
    refreshToken: refresh.token,
    expiresIn: ACCESS_TOKEN_TTL_SEC,
    admin: toAdminView(fresh_),
  };
}

const sessionEnded = () =>
  AppError.unauthenticated('Your admin session has ended. Please sign in again.');

/** Rotates the admin refresh token; reuse of an old one ends the session (theft protection). */
export async function refresh(refreshToken: string): Promise<Omit<AdminAuthResult, 'admin'>> {
  const match = REFRESH_TOKEN.exec(refreshToken);
  if (!match) throw sessionEnded();
  const session = await repo.findAdminSession(db, match[1] as string);
  if (!session) throw sessionEnded();
  const now = Date.now();
  if (
    session.revoked_at ||
    new Date(session.expires_at).getTime() <= now ||
    now - new Date(session.last_seen_at).getTime() > ADMIN_IDLE_TIMEOUT_MS
  ) {
    throw sessionEnded();
  }
  const hash = sha256Hex(refreshToken);
  if (!hexEquals(session.refresh_hash, hash)) {
    await repo.revokeAdminSessions(
      db,
      { adminId: session.admin_id, sessionId: session.id },
      'refresh_token_reuse',
    );
    logger.warn({ adminSessionId: session.id }, 'admin refresh token reuse detected');
    throw sessionEnded();
  }
  const admin = await repo.findAdminById(db, session.admin_id);
  if (!admin || admin.status !== 'active') throw sessionEnded();

  const next = newRefreshToken(session.id);
  if (!(await repo.rotateAdminSession(db, session.id, hash, next.hash))) throw sessionEnded();
  return {
    accessToken: await signAdminAccessToken({
      sub: admin.id,
      roles: admin.roles as AdminRole[],
      sid: session.id,
      tv: admin.token_version,
    }),
    refreshToken: next.token,
    expiresIn: ACCESS_TOKEN_TTL_SEC,
  };
}

/** Ends this admin session. Unknown or dead tokens are a no-op. */
export async function logout(refreshToken: string, meta: AdminMeta): Promise<void> {
  const match = REFRESH_TOKEN.exec(refreshToken);
  if (!match) return;
  const session = await repo.findAdminSession(db, match[1] as string);
  if (!session || session.revoked_at || !hexEquals(session.refresh_hash, sha256Hex(refreshToken))) {
    return;
  }
  await db.transaction().execute(async (trx) => {
    await repo.revokeAdminSessions(
      trx,
      { adminId: session.admin_id, sessionId: session.id },
      'logout',
    );
    await insertAudit(trx, {
      actorType: 'admin',
      actorId: session.admin_id,
      action: 'admin.logout',
      targetType: 'admin',
      targetId: session.admin_id,
      ip: meta.ip,
    });
  });
}

export async function me(adminId: string): Promise<AdminView> {
  const admin = await repo.findAdminById(db, adminId);
  if (!admin) throw AppError.unauthenticated();
  return toAdminView(admin);
}

/** Changes the caller's password; other sessions end (this one stays). */
export async function changePassword(
  adminId: string,
  sessionId: string,
  input: { currentPassword: string; newPassword: string },
  meta: AdminMeta,
): Promise<void> {
  const admin = await repo.findAdminById(db, adminId);
  if (!admin?.password_hash) throw AppError.unauthenticated();
  if (!(await verifyPassword(admin.password_hash, input.currentPassword))) {
    throw AppError.validation([
      {
        location: 'body',
        path: 'currentPassword',
        message: 'The current password is wrong.',
        code: 'custom',
      },
    ]);
  }
  if (await isBreachedPassword(input.newPassword)) {
    throw AppError.businessRule(
      'PASSWORD_BREACHED',
      'This password has appeared in a data breach. Choose a different one.',
    );
  }
  const hash = await hashPassword(input.newPassword);
  await db.transaction().execute(async (trx) => {
    await repo.updateAdmin(trx, adminId, { password_hash: hash });
    await trx
      .updateTable('admin_sessions')
      .set({ revoked_at: new Date(), revoke_reason: 'password_changed' })
      .where('admin_id', '=', adminId)
      .where('id', '!=', sessionId)
      .where('revoked_at', 'is', null)
      .execute();
    await insertAudit(trx, {
      actorType: 'admin',
      actorId: adminId,
      action: 'admin.password_change',
      targetType: 'admin',
      targetId: adminId,
      ip: meta.ip,
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Admin management (super only; also used by the admin-create script)

export function generateTemporaryPassword(): string {
  // 24 characters, ~144 bits: shown once, changed by the admin after the first login.
  return randomToken(18);
}

/**
 * Creates an admin with a one-time password (returned once, never stored in clear or logged).
 * `actorId` null = created by the server script.
 */
export async function createAdmin(
  input: CreateAdminBody,
  actor: { adminId: string | null; ip: string | null },
): Promise<{ admin: AdminView; temporaryPassword: string }> {
  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);
  try {
    const row = await db.transaction().execute(async (trx) => {
      const created = await repo.insertAdmin(trx, {
        email: input.email,
        name: input.name,
        roles: input.roles,
        passwordHash,
      });
      await insertAudit(trx, {
        actorType: actor.adminId ? 'admin' : 'system',
        actorId: actor.adminId,
        action: 'admin.create',
        targetType: 'admin',
        targetId: created.id,
        ip: actor.ip,
        meta: { email: input.email, roles: input.roles },
      });
      return created;
    });
    return { admin: toAdminView(row), temporaryPassword };
  } catch (err) {
    if (isUniqueViolation(err, 'admin_users_email_key')) {
      throw AppError.conflict('ADMIN_EXISTS', 'An admin with this email already exists.');
    }
    throw err;
  }
}

/**
 * Gives an admin a new one-time password (lost password): returned once, never stored in clear or
 * logged. Every session ends, failures / lock are cleared. Used by the admin-reset-password script.
 */
/** Admin reset tokens live in Redis (auth_tokens belongs to app users): 10 minutes, newest only. */
export const ADMIN_PASSWORD_RESET_TTL_SEC = 10 * 60;
const resetKey = (hash: string) => `admin:pwreset:${hash}`;
const latestResetKey = (adminId: string) => `admin:pwreset:latest:${adminId}`;

const adminResetTokenInvalid = () =>
  AppError.businessRule(
    'TOKEN_INVALID',
    'This reset link is wrong, used or expired. Ask for a new one.',
  );

/**
 * POST /v1/admin/auth/password/forgot. TEMPORARY, like the app's forgot-password (no OTP / email
 * yet): the reset token is returned in the response. Protected only by the admin IP allow-list and
 * rate limits (5 / hour / email). Unknown or disabled admin → 404 ACCOUNT_NOT_FOUND. Audited.
 */
export async function forgotAdminPassword(
  email: string,
  meta: AdminMeta,
): Promise<{ accountFound: true; resetToken: string; expiresAt: string }> {
  await enforce(`admin-forgot:${email}`, 10, 3600);
  const admin = await repo.findAdminByEmail(db, email);
  if (!admin || admin.status !== 'active') {
    throw new AppError(404, 'ACCOUNT_NOT_FOUND', 'No active admin with this email.');
  }
  const token = randomToken();
  const hash = sha256Hex(token);
  await redis
    .multi()
    .set(resetKey(hash), admin.id, 'EX', ADMIN_PASSWORD_RESET_TTL_SEC)
    .set(latestResetKey(admin.id), hash, 'EX', ADMIN_PASSWORD_RESET_TTL_SEC)
    .exec();
  await insertAudit(db, {
    actorType: 'system',
    actorId: null,
    action: 'admin.password_forgot',
    targetType: 'admin',
    targetId: admin.id,
    ip: meta.ip,
  });
  return {
    accountFound: true,
    resetToken: token,
    expiresAt: new Date(Date.now() + ADMIN_PASSWORD_RESET_TTL_SEC * 1000).toISOString(),
  };
}

/**
 * POST /v1/admin/auth/password/reset: sets the new password with a token from forgot (once, newest
 * only, 10 minutes). Clears a lockout, ends every session. Audited.
 */
export async function resetAdminPasswordWithToken(
  resetToken: string,
  newPassword: string,
  meta: AdminMeta,
): Promise<void> {
  if (await isBreachedPassword(newPassword)) {
    throw AppError.businessRule(
      'PASSWORD_BREACHED',
      'This password has appeared in a data breach. Choose a different one.',
    );
  }
  const hash = sha256Hex(resetToken);
  // GETDEL: a token works once, even with two requests at the same moment.
  const adminId = await redis.getdel(resetKey(hash));
  if (!adminId) throw adminResetTokenInvalid();
  if ((await redis.get(latestResetKey(adminId))) !== hash) throw adminResetTokenInvalid();
  await redis.del(latestResetKey(adminId));
  const passwordHash = await hashPassword(newPassword);
  await db.transaction().execute(async (trx) => {
    const admin = await repo.findAdminById(trx, adminId, { forUpdate: true });
    if (!admin || admin.status !== 'active') throw adminResetTokenInvalid();
    await repo.updateAdmin(trx, adminId, {
      password_hash: passwordHash,
      failed_logins: 0,
      locked_until: null,
    });
    await repo.bumpAdminTokenVersion(trx, adminId);
    await repo.revokeAdminSessions(trx, { adminId }, 'password_reset');
    await insertAudit(trx, {
      actorType: 'system',
      actorId: null,
      action: 'admin.password_reset',
      targetType: 'admin',
      targetId: adminId,
      ip: meta.ip,
      meta: { via: 'forgot_password' },
    });
  });
}

export async function resetAdminPassword(
  email: string,
  actor: { adminId: string | null; ip: string | null } = { adminId: null, ip: null },
): Promise<{ admin: AdminView; temporaryPassword: string }> {
  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);
  const id = await db.transaction().execute(async (trx) => {
    const found = await repo.findAdminByEmail(trx, email);
    if (!found) throw AppError.notFound('No admin with this email.');
    await repo.updateAdmin(trx, found.id, {
      password_hash: passwordHash,
      failed_logins: 0,
      locked_until: null,
    });
    await repo.bumpAdminTokenVersion(trx, found.id);
    await repo.revokeAdminSessions(trx, { adminId: found.id }, 'password_reset');
    await insertAudit(trx, {
      actorType: actor.adminId ? 'admin' : 'system',
      actorId: actor.adminId,
      action: 'admin.password_reset',
      targetType: 'admin',
      targetId: found.id,
      ip: actor.ip,
      meta: { via: actor.adminId ? 'api' : 'script' },
    });
    return found.id;
  });
  return { admin: await me(id), temporaryPassword };
}

export async function listAdmins(): Promise<AdminView[]> {
  return (await repo.listAdmins(db)).map(toAdminView);
}

/** Disables an admin: every session ends at once. You can't disable yourself. */
export async function disableAdmin(
  targetId: string,
  actor: { adminId: string; ip: string | null },
) {
  if (targetId === actor.adminId) {
    throw AppError.conflict('CANNOT_DISABLE_SELF', "You can't disable your own account.");
  }
  await db.transaction().execute(async (trx) => {
    const supers = await repo.lockActiveSupers(trx);
    const admin = await repo.findAdminById(trx, targetId, { forUpdate: true });
    if (!admin) throw AppError.notFound('Admin not found.');
    assertSuperRemains(supers, targetId, false);
    await repo.updateAdmin(trx, targetId, { status: 'disabled' });
    await repo.bumpAdminTokenVersion(trx, targetId);
    await repo.revokeAdminSessions(trx, { adminId: targetId }, 'disabled');
    await insertAudit(trx, {
      actorType: 'admin',
      actorId: actor.adminId,
      action: 'admin.disable',
      targetType: 'admin',
      targetId,
      ip: actor.ip,
    });
  });
  return me(targetId);
}

/** Clears an admin's MFA (lost phone): they set it up again at the next login. Sessions end. */
/** There must always be at least one active super admin. */
function assertSuperRemains(activeSupers: string[], targetId: string, targetStaysSuper: boolean) {
  const others = activeSupers.filter((id) => id !== targetId).length;
  const targetIsSuper = activeSupers.includes(targetId);
  if (targetIsSuper && !targetStaysSuper && others === 0) {
    throw AppError.conflict(
      'LAST_SUPER_ADMIN',
      'This is the only active super admin. Make another admin super first.',
    );
  }
}

/**
 * PATCH /v1/admin/admins/:id (super only): replace an admin's roles (1–3 of verifier, moderator,
 * super). Allowed on yourself too, but at least one active super admin must remain (409
 * LAST_SUPER_ADMIN). Roles are read from the database on every request, so the change applies at
 * once without signing the admin out. Audited.
 */
export async function updateAdminRoles(
  targetId: string,
  input: UpdateAdminRolesBody,
  actor: { adminId: string; ip: string | null },
) {
  await db.transaction().execute(async (trx) => {
    // Lock the super rows first (same order as disableAdmin), so two supers demoting each other
    // at the same moment can't both succeed.
    const supers = await repo.lockActiveSupers(trx);
    const admin = await repo.findAdminById(trx, targetId, { forUpdate: true });
    if (!admin) throw AppError.notFound('Admin not found.');
    const before = [...(admin.roles as string[])].sort();
    const after = [...input.roles].sort();
    if (before.join() === after.join()) return;
    assertSuperRemains(supers, targetId, after.includes('super'));
    await repo.updateAdmin(trx, targetId, { roles: after });
    await insertAudit(trx, {
      actorType: 'admin',
      actorId: actor.adminId,
      action: 'admin.roles_change',
      targetType: 'admin',
      targetId,
      ip: actor.ip,
      meta: { before, after },
    });
  });
  return me(targetId);
}

export async function resetMfa(targetId: string, actor: { adminId: string; ip: string | null }) {
  await db.transaction().execute(async (trx) => {
    const admin = await repo.findAdminById(trx, targetId, { forUpdate: true });
    if (!admin) throw AppError.notFound('Admin not found.');
    await repo.updateAdmin(trx, targetId, { mfa_secret: null, mfa_enabled_at: null });
    await repo.bumpAdminTokenVersion(trx, targetId);
    await repo.revokeAdminSessions(trx, { adminId: targetId }, 'mfa_reset');
    await insertAudit(trx, {
      actorType: 'admin',
      actorId: actor.adminId,
      action: 'admin.mfa_reset',
      targetType: 'admin',
      targetId,
      ip: actor.ip,
    });
  });
  return me(targetId);
}
