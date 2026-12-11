import { env } from '../../config/env.js';
import { db } from '../../db/kysely.js';
import { randomToken, sha256Hex } from '../../lib/crypto.js';
import { email as emailSender } from '../../lib/email.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import {
  hashPassword,
  isBreachedPassword,
  verifyAgainstDummy,
  verifyPassword,
} from '../../lib/password.js';
import { consume, enforce } from '../../lib/rateLimit.js';
import * as repo from './auth.repo.js';
import type { DeviceInfo } from './auth.repo.js';
import { isUniqueViolation } from './auth.errors.js';
import * as sessions from './session.service.js';
import type { AuthResult, RequestMeta } from './session.service.js';

const EMAIL_VERIFY_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;

const invalidCredentials = () =>
  new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
const invalidLink = () =>
  AppError.businessRule('TOKEN_INVALID', 'This link is invalid or has expired.');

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

async function sendVerificationEmail(userId: string, address: string): Promise<void> {
  const token = randomToken();
  await db.transaction().execute(async (trx) => {
    await repo.expireOpenAuthTokens(trx, userId, 'email_verify');
    await repo.insertAuthToken(trx, {
      userId,
      purpose: 'email_verify',
      tokenHash: sha256Hex(token),
      email: address,
      expiresAt: new Date(Date.now() + EMAIL_VERIFY_TTL_MS),
    });
  });
  const link = `${env.PUBLIC_BASE_URL}/auth/verify-email?token=${token}`;
  await emailSender.send({
    to: address,
    subject: 'Verify your email for Advo360',
    text: `Tap the link below to verify your email address:\n\n${link}\n\nThe link is valid for 24 hours. If you didn't sign up for Advo360, ignore this email.`,
    tag: 'email-verify',
  });
}

export interface EmailSignupInput {
  fullName: string;
  email: string;
  password: string;
  role: 'client' | 'advocate';
  device: DeviceInfo;
}

/** POST /v1/auth/email/signup → AuthResult with next = enrolment / permissions. */
export async function signup(input: EmailSignupInput, meta: RequestMeta): Promise<AuthResult> {
  await enforce(`signup:email:${input.email}`, 5, 3600);

  const existing = await repo.findUserByEmail(db, input.email);
  if (existing) throw await accountExists(existing.id);

  await assertPasswordAllowed(input.password);
  const passwordHash = await hashPassword(input.password);

  let created: { userId: string; session: Awaited<ReturnType<typeof sessions.createSession>> };
  try {
    created = await db.transaction().execute(async (trx) => {
      const userId = await repo.insertUser(trx, {
        role: input.role,
        fullName: input.fullName,
        email: input.email,
        passwordHash,
      });
      await repo.upsertIdentity(trx, {
        userId,
        provider: 'email',
        providerUid: input.email,
        email: input.email,
      });
      await repo.createAccountScaffolding(trx, userId, input.role);
      const session = await sessions.createSession(trx, userId, input.device, meta);
      return { userId, session };
    });
  } catch (err) {
    if (isUniqueViolation(err, 'users_email_key')) {
      const winner = await repo.findUserByEmail(db, input.email);
      if (winner) throw await accountExists(winner.id);
    }
    throw err;
  }

  // The account exists either way; a failed email can be re-sent later.
  await sendVerificationEmail(created.userId, input.email).catch((err) =>
    logger.error({ err, userId: created.userId }, 'verification email failed'),
  );

  return sessions.buildAuthResult(created.userId, created.session, {
    isNewUser: true,
    signupFlow: true,
  });
}

/** POST /v1/auth/email/login. Unknown email and wrong password return the same error. */
export async function login(
  input: { email: string; password: string; device: DeviceInfo },
  meta: RequestMeta,
): Promise<AuthResult> {
  await enforce(`login:email:${input.email}`, 10, 15 * 60);

  const user = await repo.findUserByEmail(db, input.email);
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

/** POST /v1/auth/email/verify */
export async function verifyEmail(token: string): Promise<void> {
  const row = await repo.consumeAuthToken(db, sha256Hex(token), 'email_verify');
  if (!row) throw invalidLink();
  // The address may have changed since the link was sent; then this link no longer applies.
  if (!(await repo.setEmailVerified(db, row.user_id, row.email))) throw invalidLink();
}

/** POST /v1/auth/password/forgot. Always succeeds, so it can't be used to probe for accounts. */
export async function forgotPassword(address: string): Promise<void> {
  const limit = await consume(`forgot:email:${address}`, 3, 3600);
  if (!limit.allowed) return;

  const user = await repo.findUserByEmail(db, address);
  if (!user || user.status !== 'active') return;

  const token = randomToken();
  await db.transaction().execute(async (trx) => {
    await repo.expireOpenAuthTokens(trx, user.id, 'password_reset');
    await repo.insertAuthToken(trx, {
      userId: user.id,
      purpose: 'password_reset',
      tokenHash: sha256Hex(token),
      email: address,
      expiresAt: new Date(Date.now() + PASSWORD_RESET_TTL_MS),
    });
  });

  const link = `${env.PUBLIC_BASE_URL}/auth/reset-password?token=${token}`;
  await emailSender
    .send({
      to: address,
      subject: 'Reset your Advo360 password',
      text: `Tap the link below to choose a new password:\n\n${link}\n\nThe link is valid for 30 minutes. If you didn't ask for this, ignore this email; your password won't change.`,
      tag: 'password-reset',
    })
    .catch((err) => logger.error({ err, userId: user.id }, 'password reset email failed'));
}

/** POST /v1/auth/password/reset. Signs out every device. */
export async function resetPassword(token: string, newPassword: string): Promise<void> {
  // Check the password first so a rejected password doesn't burn the link.
  await assertPasswordAllowed(newPassword);
  const passwordHash = await hashPassword(newPassword);

  const row = await repo.consumeAuthToken(db, sha256Hex(token), 'password_reset');
  if (!row) throw invalidLink();

  const revoked = await db.transaction().execute(async (trx) => {
    await repo.setPasswordHash(trx, row.user_id, passwordHash);
    await repo.upsertIdentity(trx, {
      userId: row.user_id,
      provider: 'email',
      providerUid: row.email,
      email: row.email,
    });
    // Following the emailed link proves the address.
    await repo.setEmailVerified(trx, row.user_id, row.email);
    return sessions.revokeAllSessions(trx, row.user_id, 'password_reset');
  });
  await sessions.afterRevokeAll(row.user_id, revoked);
}
