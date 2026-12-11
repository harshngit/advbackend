import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import { socialAuth, type SocialProfile } from '../../lib/social.js';
import * as repo from './auth.repo.js';
import type { DeviceInfo } from './auth.repo.js';
import { isUniqueViolation } from './auth.errors.js';
import * as sessions from './session.service.js';
import type { AuthResult, RequestMeta } from './session.service.js';

/** 409 ACCOUNT_EXISTS with the sign-in methods on the account, so the app can offer them. */
async function accountExists(userId: string): Promise<AppError> {
  const methods = await repo.listIdentityProviders(db, userId);
  return AppError.conflict(
    'ACCOUNT_EXISTS',
    'An account with this email already exists. Log in to continue.',
    { methods },
  );
}

interface SocialSignInOptions {
  role?: 'client' | 'advocate';
  fullName?: string | null;
  device: DeviceInfo;
}

/**
 * Shared Google / Apple flow (spec §3):
 *  - known provider id → log in;
 *  - new id whose email belongs to another account → 409 ACCOUNT_EXISTS (the user logs in with an
 *    existing method instead);
 *  - otherwise sign up (role required) → next = enrolment / permissions.
 */
async function signIn(
  profile: SocialProfile,
  options: SocialSignInOptions,
  meta: RequestMeta,
): Promise<AuthResult> {
  const knownUserId = await repo.findUserIdByIdentity(db, profile.provider, profile.sub);
  if (knownUserId) {
    const subject = await repo.loadAuthSubject(db, knownUserId);
    sessions.assertCanSignIn(subject);
    const session = await db.transaction().execute(async (trx) => {
      if (subject.deletionRequestedAt) await repo.setDeletionRequested(trx, subject.id, false);
      return sessions.createSession(trx, subject.id, options.device, meta);
    });
    return sessions.buildAuthResult(subject.id, session, { isNewUser: false, signupFlow: false });
  }

  if (profile.email) {
    const existing = await repo.findUserByEmail(db, profile.email);
    if (existing) throw await accountExists(existing.id);
  }

  if (!options.role) {
    throw AppError.businessRule('ROLE_REQUIRED', "Choose whether you're an advocate or a client.");
  }
  const role = options.role;

  try {
    const { userId, session } = await db.transaction().execute(async (trx) => {
      const userId = await repo.insertUser(trx, {
        role,
        fullName: options.fullName?.trim() || profile.name,
        email: profile.email,
        emailVerified: profile.email !== null && profile.emailVerified,
      });
      await repo.upsertIdentity(trx, {
        userId,
        provider: profile.provider,
        providerUid: profile.sub,
        email: profile.email,
      });
      await repo.createAccountScaffolding(trx, userId, role);
      const session = await sessions.createSession(trx, userId, options.device, meta);
      return { userId, session };
    });
    return sessions.buildAuthResult(userId, session, { isNewUser: true, signupFlow: true });
  } catch (err) {
    if (isUniqueViolation(err, 'users_email_key') && profile.email) {
      const winner = await repo.findUserByEmail(db, profile.email);
      if (winner) throw await accountExists(winner.id);
    }
    if (isUniqueViolation(err, 'auth_identities_provider_provider_uid_key')) {
      // Two simultaneous first sign-ins with the same account: the other one created it.
      return signIn(profile, options, meta);
    }
    throw err;
  }
}

/** POST /v1/auth/google */
export async function googleSignIn(
  input: { idToken: string; role?: 'client' | 'advocate'; device: DeviceInfo },
  meta: RequestMeta,
): Promise<AuthResult> {
  const profile = await socialAuth.verifyGoogle(input.idToken);
  return signIn(profile, { role: input.role, device: input.device }, meta);
}

// Apple sign-in is disabled for now (see auth.routes.ts).
// /**
//  * POST /v1/auth/apple. Apple sends the user's name to the app only on the first sign-in, so the
//  * app forwards it as `fullName`.
//  */
// export async function appleSignIn(
//   input: {
//     identityToken: string;
//     authorizationCode: string;
//     fullName?: string;
//     role?: 'client' | 'advocate';
//     device: DeviceInfo;
//   },
//   meta: RequestMeta,
// ): Promise<AuthResult> {
//   const profile = await socialAuth.verifyApple(input.identityToken);
//   return signIn(
//     profile,
//     { role: input.role, fullName: input.fullName, device: input.device },
//     meta,
//   );
// }
