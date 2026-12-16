import type { Request, RequestHandler } from 'express';
import { AppError } from '../lib/errors.js';
import { verifyAccessToken, type AdvStatus, type UserRole } from '../lib/jwt.js';
import { getAuthState, isSessionRevoked } from '../modules/auth/auth.cache.js';
import { subjectFromRefreshToken } from '../modules/auth/session.service.js';

export interface AuthContext {
  userId: string;
  role: UserRole;
  advStatus: AdvStatus | null;
  premium: boolean;
  sessionId: string;
  /** `refresh_token` only for the SOS exemption (X-Refresh-Token). */
  via: 'access_token' | 'refresh_token';
}

function bearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  return header.slice('Bearer '.length).trim() || null;
}

/**
 * App access token → auth context, with the same checks as every bearer route (signature, expiry,
 * deleted / suspended account, revoked session, token version). Used by the realtime gateway too.
 */
export async function resolveAccessToken(token: string): Promise<AuthContext> {
  const claims = await verifyAccessToken(token);
  const [state, revoked] = await Promise.all([
    getAuthState(claims.sub),
    isSessionRevoked(claims.sid),
  ]);
  if (!state || state.status === 'deleted') throw AppError.unauthenticated();
  if (state.status === 'suspended') {
    throw AppError.forbidden('This account has been suspended.', 'ACCOUNT_SUSPENDED');
  }
  if (revoked || claims.tv < state.tv) {
    throw AppError.unauthenticated('Your session has ended. Please sign in again.');
  }
  return {
    userId: claims.sub,
    role: claims.role,
    // The cached state is current (refreshed on every status change); the claim may be 15 min old.
    advStatus: state.advStatus !== undefined ? state.advStatus : claims.advStatus,
    premium: claims.premium,
    sessionId: claims.sid,
    via: 'access_token',
  };
}

/**
 * Requires `Authorization: Bearer <accessToken>`; sets `req.auth`.
 *
 * `refreshTokenFallback` implements the SOS exemption (spec §3): when the access token is missing
 * or expired, a valid `X-Refresh-Token` is accepted (without rotating it) so an SOS is never
 * blocked by an expired session. Use it on POST /v1/sos only.
 */
export function authenticate(options: { refreshTokenFallback?: boolean } = {}): RequestHandler {
  return (req, _res, next) => {
    const run = async () => {
      const token = bearerToken(req);
      try {
        if (!token) throw AppError.unauthenticated();
        req.auth = await resolveAccessToken(token);
      } catch (err) {
        const fallbackAllowed =
          options.refreshTokenFallback &&
          err instanceof AppError &&
          (err.code === 'TOKEN_EXPIRED' || err.code === 'UNAUTHENTICATED');
        const refreshToken = req.headers['x-refresh-token'];
        if (!fallbackAllowed || typeof refreshToken !== 'string') throw err;

        const found = await subjectFromRefreshToken(refreshToken);
        if (!found) throw err;
        req.auth = {
          userId: found.subject.id,
          role: found.subject.role,
          advStatus: found.subject.advStatus,
          premium: found.subject.premium,
          sessionId: found.sessionId,
          via: 'refresh_token',
        };
      }
    };
    run().then(() => next(), next);
  };
}

/** Sets `req.auth` when a valid bearer token is present; anonymous requests pass through. */
export const optionalAuthenticate: RequestHandler = (req, _res, next) => {
  const token = bearerToken(req);
  if (!token) {
    next();
    return;
  }
  resolveAccessToken(token).then((auth) => {
    req.auth = auth;
    next();
  }, next);
};

/**
 * Role / verification / Premium gate (spec §4), e.g. `allow(['advocate'], { verified: true })`.
 * Must run after `authenticate()`.
 */
export function allow(
  roles: UserRole[] | 'any',
  options: { verified?: boolean; premium?: boolean } = {},
): RequestHandler {
  return (req, _res, next) => {
    const auth = req.auth;
    if (!auth) {
      next(AppError.unauthenticated());
      return;
    }
    if (roles !== 'any' && !roles.includes(auth.role)) {
      next(AppError.forbidden());
      return;
    }
    if (options.verified && auth.advStatus !== 'verified') {
      next(
        AppError.forbidden(
          'This is available once your enrolment is verified.',
          'ADVOCATE_NOT_VERIFIED',
        ),
      );
      return;
    }
    if (options.premium && !auth.premium) {
      next(AppError.forbidden('This needs Advo360 Premium.', 'PREMIUM_REQUIRED'));
      return;
    }
    next();
  };
}

/** The authenticated caller, for controllers behind `authenticate()`. */
export function requireAuth(req: Request): AuthContext {
  if (!req.auth) throw AppError.unauthenticated();
  return req.auth;
}
