import { db } from '../../db/kysely.js';
import { hexEquals, hmacHex, randomDigits } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { maskPhone } from '../../lib/phone.js';
import { enforce } from '../../lib/rateLimit.js';
import { sms } from '../../lib/sms.js';
import { uuidv7 } from '../../lib/uuid.js';
import type { AuthContext } from '../../middleware/auth.js';
import * as repo from './auth.repo.js';
import type { DeviceInfo, OtpPurpose } from './auth.repo.js';
import { isUniqueViolation } from './auth.errors.js';
import * as sessions from './session.service.js';
import type { AuthResult, RequestMeta } from './session.service.js';

export const OTP_LENGTH = 6;
export const OTP_TTL_SEC = 5 * 60;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_RESEND_AFTER_SEC = 30;
const OTP_MAX_PER_HOUR = 5;

const codeHash = (otpRequestId: string, code: string) => hmacHex('otp', `${otpRequestId}:${code}`);

const phoneInUse = () =>
  AppError.conflict('PHONE_IN_USE', 'This mobile number is already registered. Please log in.');

export interface SendOtpInput {
  phone: string; // E.164, already normalised
  purpose: OtpPurpose;
}

export interface SendOtpResult {
  otpRequestId: string;
  expiresAt: string;
  resendAfterSec: number;
  codeLength: number;
}

/** Purpose-specific checks before spending an SMS. */
async function checkCanSend(
  input: SendOtpInput,
  auth: AuthContext | undefined,
): Promise<string | null> {
  const owner = await repo.findUserIdByPhone(db, input.phone);

  switch (input.purpose) {
    case 'signup':
      if (owner && owner.status !== 'deleted') throw phoneInUse();
      return null;

    case 'login':
      if (!owner || owner.status === 'deleted') {
        throw new AppError(
          404,
          'ACCOUNT_NOT_FOUND',
          'No account uses this number. Please sign up.',
        );
      }
      if (owner.status === 'suspended') {
        throw AppError.forbidden('This account has been suspended.', 'ACCOUNT_SUSPENDED');
      }
      return owner.id;

    case 'verify_phone':
    case 'change_phone': {
      if (!auth) throw AppError.unauthenticated();
      if (owner && owner.id !== auth.userId) throw phoneInUse();
      if (input.purpose === 'verify_phone') {
        const subject = await repo.loadAuthSubject(db, auth.userId);
        if (subject?.phoneVerifiedAt) {
          throw AppError.conflict(
            'PHONE_ALREADY_VERIFIED',
            'Your mobile number is already verified. Use "Change number" instead.',
          );
        }
      } else if (owner?.id === auth.userId) {
        throw AppError.conflict('PHONE_UNCHANGED', 'This is already your mobile number.');
      }
      return auth.userId;
    }
  }
}

/** POST /v1/auth/otp/send */
export async function sendOtp(
  input: SendOtpInput,
  auth: AuthContext | undefined,
  meta: RequestMeta,
): Promise<SendOtpResult> {
  const userId = await checkCanSend(input, auth);

  await enforce(
    `otp:30s:${input.phone}`,
    1,
    OTP_RESEND_AFTER_SEC,
    'Please wait before requesting another code.',
  );
  await enforce(
    `otp:1h:${input.phone}`,
    OTP_MAX_PER_HOUR,
    3600,
    'Too many codes requested. Try again later.',
  );

  const code = randomDigits(OTP_LENGTH);
  const otpRequestId = uuidv7();
  const expiresAt = new Date(Date.now() + OTP_TTL_SEC * 1000);

  await db.transaction().execute(async (trx) => {
    await repo.expireOpenOtpRequests(trx, input.phone, input.purpose);
    await repo.insertOtpRequest(trx, {
      id: otpRequestId,
      phoneE164: input.phone,
      purpose: input.purpose,
      userId,
      codeHash: codeHash(otpRequestId, code),
      expiresAt,
      ip: meta.ip,
    });
  });

  try {
    await sms.sendOtp(input.phone, code);
  } catch (err) {
    await db
      .updateTable('otp_requests')
      .set({ expires_at: new Date() })
      .where('id', '=', otpRequestId)
      .execute();
    throw err;
  }

  logger.info({ otpRequestId, phone: maskPhone(input.phone), purpose: input.purpose }, 'otp sent');
  return {
    otpRequestId,
    expiresAt: expiresAt.toISOString(),
    resendAfterSec: OTP_RESEND_AFTER_SEC,
    codeLength: OTP_LENGTH,
  };
}

export interface VerifyOtpInput {
  otpRequestId: string;
  code: string;
  role?: 'client' | 'advocate';
  device?: DeviceInfo;
}

const otpExpired = () =>
  AppError.businessRule('OTP_EXPIRED', 'This code has expired. Please request a new one.');
const otpLocked = () =>
  AppError.businessRule('OTP_LOCKED', 'Too many wrong attempts. Please request a new code.');

/** Checks the code and consumes the request. Returns the verified request row. */
async function checkCode(input: VerifyOtpInput) {
  const otp = await repo.findOtpRequest(db, input.otpRequestId);
  if (!otp || otp.consumed_at || otp.expires_at <= new Date()) throw otpExpired();
  if (otp.locked_at) throw otpLocked();

  if (!hexEquals(otp.code_hash, codeHash(otp.id, input.code))) {
    const attempts = await repo.recordFailedOtpAttempt(db, otp.id, OTP_MAX_ATTEMPTS);
    if (attempts === undefined) throw otpExpired();
    const attemptsLeft = Math.max(0, OTP_MAX_ATTEMPTS - attempts);
    if (attemptsLeft === 0) throw otpLocked();
    throw AppError.businessRule(
      'OTP_INVALID',
      `The code is incorrect. ${attemptsLeft} attempt${attemptsLeft === 1 ? '' : 's'} left.`,
      { attemptsLeft },
    );
  }
  return otp;
}

function requireDevice(device: DeviceInfo | undefined): DeviceInfo {
  if (!device) {
    throw AppError.validation([
      { location: 'body', path: 'device', message: 'Required', code: 'invalid_type' },
    ]);
  }
  return device;
}

/** POST /v1/auth/otp/verify */
export async function verifyOtp(
  input: VerifyOtpInput,
  auth: AuthContext | undefined,
  meta: RequestMeta,
): Promise<AuthResult> {
  const otp = await checkCode(input);
  const purpose = otp.purpose as OtpPurpose;

  // Validate purpose-specific inputs before consuming the code, so a missing field is retryable.
  if (purpose === 'signup' && !input.role) {
    throw AppError.businessRule('ROLE_REQUIRED', "Choose whether you're an advocate or a client.");
  }
  if (purpose === 'signup' || purpose === 'login') requireDevice(input.device);
  if (purpose === 'verify_phone' && (!auth || auth.userId !== otp.user_id)) {
    throw AppError.unauthenticated();
  }
  if (purpose === 'change_phone') {
    throw AppError.businessRule(
      'OTP_PURPOSE_MISMATCH',
      'Use PUT /v1/me/phone to change your number.',
    );
  }

  if (!(await repo.consumeOtpRequest(db, otp.id))) throw otpExpired();

  switch (purpose) {
    case 'signup':
      return signUpWithPhone(otp.phone_e164, input.role!, requireDevice(input.device), meta);
    case 'login':
      return logInWithPhone(otp.phone_e164, requireDevice(input.device), meta);
    case 'verify_phone':
      return attachVerifiedPhone(auth!, otp.phone_e164);
  }
}

async function signUpWithPhone(
  phone: string,
  role: 'client' | 'advocate',
  device: DeviceInfo,
  meta: RequestMeta,
): Promise<AuthResult> {
  try {
    const { userId, session } = await db.transaction().execute(async (trx) => {
      const userId = await repo.insertUser(trx, { role, phoneE164: phone, phoneVerified: true });
      await repo.upsertIdentity(trx, { userId, provider: 'phone', providerUid: phone });
      await repo.createAccountScaffolding(trx, userId, role);
      if (role === 'client') await repo.linkInvitedCases(trx, userId, phone);
      const session = await sessions.createSession(trx, userId, device, meta);
      return { userId, session };
    });
    return sessions.buildAuthResult(userId, session, { isNewUser: true, signupFlow: true });
  } catch (err) {
    if (isUniqueViolation(err, 'users_phone_e164_key')) throw phoneInUse();
    throw err;
  }
}

async function logInWithPhone(
  phone: string,
  device: DeviceInfo,
  meta: RequestMeta,
): Promise<AuthResult> {
  const owner = await repo.findUserIdByPhone(db, phone);
  const subject = owner ? await repo.loadAuthSubject(db, owner.id) : undefined;
  sessions.assertCanSignIn(subject);

  const session = await db.transaction().execute(async (trx) => {
    if (subject.deletionRequestedAt) await repo.setDeletionRequested(trx, subject.id, false);
    return sessions.createSession(trx, subject.id, device, meta);
  });
  return sessions.buildAuthResult(subject.id, session, { isNewUser: false, signupFlow: false });
}

/**
 * Completes the mandatory phone step after email / Google / Apple sign-up. Returns a full
 * AuthResult with a rotated refresh token for the current session.
 */
async function attachVerifiedPhone(auth: AuthContext, phone: string): Promise<AuthResult> {
  try {
    const refreshToken = await db.transaction().execute(async (trx) => {
      await repo.setVerifiedPhone(trx, auth.userId, phone);
      await repo.upsertIdentity(trx, {
        userId: auth.userId,
        provider: 'phone',
        providerUid: phone,
      });
      if (auth.role === 'client') await repo.linkInvitedCases(trx, auth.userId, phone);
      return sessions.reissueRefreshToken(trx, auth.sessionId);
    });
    return sessions.buildAuthResult(
      auth.userId,
      { sessionId: auth.sessionId, refreshToken },
      { isNewUser: false, signupFlow: true },
    );
  } catch (err) {
    if (isUniqueViolation(err, 'users_phone_e164_key')) throw phoneInUse();
    throw err;
  }
}
