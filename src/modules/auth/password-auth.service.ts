import { db } from '../../db/kysely.js';
import { randomToken, sha256Hex } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import {
  hashPassword,
  isBreachedPassword,
  verifyAgainstDummy,
  verifyPassword,
} from '../../lib/password.js';
import { normaliseIndianMobile } from '../../lib/phone.js';
import { enforce } from '../../lib/rateLimit.js';
import * as repo from './auth.repo.js';
import type { DeviceInfo } from './auth.repo.js';
import { isUniqueViolation } from './auth.errors.js';
import * as sessions from './session.service.js';
import type { AuthResult, RequestMeta } from './session.service.js';

/** How long the app has, after "yes, account found", to submit the new password. */
const PASSWORD_RESET_TTL_MS = 10 * 60 * 1000;

const invalidCredentials = () =>
  new AppError(401, 'INVALID_CREDENTIALS', 'Email/phone or password is incorrect.');
const accountNotFound = () =>
  new AppError(404, 'ACCOUNT_NOT_FOUND', 'No account found with this email or phone number.');
const invalidResetToken = () =>
  AppError.businessRule(
    'TOKEN_INVALID',
    'Reset token is wrong, already used or expired (tokens last 10 minutes and only the newest ' +
      'one works). Call /v1/auth/password/forgot again and paste the new resetToken.',
  );
const phoneInUse = () =>
  AppError.conflict('PHONE_IN_USE', 'This phone number is already linked to another account.');

/** 409 ACCOUNT_EXISTS with the sign-in methods on the account, so the app can offer them. */
export async function accountExists(userId: string): Promise<AppError> {
  const methods = await repo.listIdentityProviders(db, userId);
  return AppError.conflict(
    'ACCOUNT_EXISTS',
    'An account with this email already exists. Log in to continue.',
    { methods },
  );
}

async function assertPasswordAllowed(password: string): Promise<void> {
  if (await isBreachedPassword(password)) {
    throw AppError.businessRule(
      'PASSWORD_BREACHED',
      'This password has appeared in a data breach. Please choose a different one.',
    );
  }
}

/**
 * The login / forgot-password identifier: anything with an `@` is an email, otherwise a phone
 * number (10 digits; +91 / 0 prefixes are tolerated). Returns undefined if it matches no account.
 */
async function findUserByIdentifier(identifier: string) {
  const value = identifier.trim();
  if (value.includes('@')) return repo.findUserByEmail(db, value.toLowerCase());
  const phone = normaliseIndianMobile(value);
  return phone ? repo.findUserByPhone(db, phone) : undefined;
}

export interface SignupInput {
  fullName: string;
  email: string;
  /** E.164, from the 10-digit `phone` field. */
  phone: string;
  password: string;
  role: 'client' | 'advocate';
  device: DeviceInfo;
}

/** POST /v1/auth/signup: email + phone + password. No email / phone verification for now. */
export async function signup(input: SignupInput, meta: RequestMeta): Promise<AuthResult> {
  await enforce(`signup:email:${input.email}`, 5, 3600);

  const existing = await repo.findUserByEmail(db, input.email);
  if (existing) throw await accountExists(existing.id);
  if (await repo.findUserByPhone(db, input.phone)) throw phoneInUse();

  await assertPasswordAllowed(input.password);
  const passwordHash = await hashPassword(input.password);

  let created: { userId: string; session: Awaited<ReturnType<typeof sessions.createSession>> };
  try {
    created = await db.transaction().execute(async (trx) => {
      const userId = await repo.insertUser(trx, {
        role: input.role,
        fullName: input.fullName,
        email: input.email,
        phoneE164: input.phone,
        passwordHash,
      });
      await repo.upsertIdentity(trx, {
        userId,
        provider: 'email',
        providerUid: input.email,
        email: input.email,
      });
      await repo.upsertIdentity(trx, {
        userId,
        provider: 'phone',
        providerUid: input.phone,
        email: null,
      });
      await repo.createAccountScaffolding(trx, userId, input.role);
      const session = await sessions.createSession(trx, userId, input.device, meta);
      return { userId, session };
    });
  } catch (err) {
    // Lost a race with a concurrent sign-up for the same email or phone.
    if (isUniqueViolation(err, 'users_email_key')) {
      const winner = await repo.findUserByEmail(db, input.email);
      if (winner) throw await accountExists(winner.id);
    }
    if (isUniqueViolation(err, 'users_phone_e164_key')) throw phoneInUse();
    throw err;
  }

  return sessions.buildAuthResult(created.userId, created.session, {
    isNewUser: true,
    signupFlow: true,
  });
}

/** POST /v1/auth/login with email or phone. Unknown account and wrong password: same error. */
export async function login(
  input: { identifier: string; password: string; device: DeviceInfo },
  meta: RequestMeta,
): Promise<AuthResult> {
  await enforce(`login:${input.identifier.trim().toLowerCase()}`, 10, 15 * 60);

  const user = await findUserByIdentifier(input.identifier);
  if (!user?.password_hash) {
    await verifyAgainstDummy(input.password);
    throw invalidCredentials();
  }
  if (!(await verifyPassword(user.password_hash, input.password))) throw invalidCredentials();

  const subject = await repo.loadAuthSubject(db, user.id);
  sessions.assertCanSignIn(subject);

  const session = await db.transaction().execute(async (trx) => {
    if (subject.deletionRequestedAt) await repo.setDeletionRequested(trx, subject.id, false);
    return sessions.createSession(trx, subject.id, input.device, meta);
  });
  return sessions.buildAuthResult(subject.id, session, { isNewUser: false, signupFlow: false });
}

/**
 * POST /v1/auth/password/forgot. If the email / phone matches an active account, answers "yes"
 * with a short-lived reset token the app passes to /password/reset; otherwise 404 (rejected).
 *
 * NOTE: there is deliberately no email / SMS check yet (product decision), so knowing an
 * account's email or phone is enough to reset its password. Add OTP or an emailed link here
 * before real users rely on this.
 */
export async function forgotPassword(
  identifier: string,
): Promise<{ accountFound: true; resetToken: string; expiresAt: string }> {
  await enforce(`forgot:${identifier.trim().toLowerCase()}`, 10, 3600);

  const user = await findUserByIdentifier(identifier);
  if (!user || user.status !== 'active') throw accountNotFound();

  const token = randomToken();
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS);
  await db.transaction().execute(async (trx) => {
    await repo.expireOpenAuthTokens(trx, user.id, 'password_reset');
    await repo.insertAuthToken(trx, {
      userId: user.id,
      purpose: 'password_reset',
      tokenHash: sha256Hex(token),
      email: user.email ?? '',
      expiresAt,
    });
  });
  return { accountFound: true, resetToken: token, expiresAt: expiresAt.toISOString() };
}

/** POST /v1/auth/password/reset. Sets the new password and signs out every device. */
export async function resetPassword(resetToken: string, newPassword: string): Promise<void> {
  // Check the password first so a rejected password doesn't burn the token.
  await assertPasswordAllowed(newPassword);
  const passwordHash = await hashPassword(newPassword);

  const row = await repo.consumeAuthToken(db, sha256Hex(resetToken), 'password_reset');
  if (!row) throw invalidResetToken();

  const revoked = await db.transaction().execute(async (trx) => {
    await repo.setPasswordHash(trx, row.user_id, passwordHash);
    return sessions.revokeAllSessions(trx, row.user_id, 'password_reset');
  });
  await sessions.afterRevokeAll(row.user_id, revoked);
}
