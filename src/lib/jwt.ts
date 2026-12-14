import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { errors as joseErrors, exportJWK, jwtVerify, SignJWT, type JWK } from 'jose';
import { z } from 'zod';
import { env, isProduction } from '../config/env.js';
import { AppError } from './errors.js';
import { logger } from './logger.js';

export const ACCESS_TOKEN_TTL_SEC = 15 * 60;
const ALGORITHM = 'EdDSA';
const AUDIENCE = 'advo360-app';

export const ADV_STATUSES = [
  'not_started',
  'pending',
  'verified',
  'rejected',
  'suspended',
] as const;
export type AdvStatus = (typeof ADV_STATUSES)[number];
export type UserRole = 'client' | 'advocate';

/** Access-token claims (spec §3): sub, role, advStatus, premium, sid; plus tv (token_version). */
export interface AccessClaims {
  sub: string;
  role: UserRole;
  advStatus: AdvStatus | null;
  premium: boolean;
  sid: string;
  tv: number;
}

const claimsSchema = z.object({
  sub: z.string().uuid(),
  role: z.enum(['client', 'advocate']),
  advStatus: z.enum(ADV_STATUSES).nullable(),
  premium: z.boolean(),
  sid: z.string().uuid(),
  tv: z.number().int().min(0),
});

function loadKeys(): { privateKey: KeyObject; publicKey: KeyObject } {
  if (env.JWT_PRIVATE_KEY_PATH) {
    const privateKey = createPrivateKey(readFileSync(env.JWT_PRIVATE_KEY_PATH));
    if (privateKey.asymmetricKeyType !== 'ed25519') {
      throw new Error('JWT_PRIVATE_KEY_PATH must be an Ed25519 private key (PEM)');
    }
    return { privateKey, publicKey: createPublicKey(privateKey) };
  }
  if (isProduction) throw new Error('JWT_PRIVATE_KEY_PATH is required in production');
  if (env.NODE_ENV === 'development') {
    logger.warn(
      'JWT_PRIVATE_KEY_PATH not set: using an ephemeral key; access tokens die on restart',
    );
  }
  return generateKeyPairSync('ed25519');
}

const keys = loadKeys();

export async function signAccessToken(
  claims: AccessClaims,
  options: { expiresInSec?: number } = {},
): Promise<string> {
  const { sub, ...rest } = claims;
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ ...rest })
    .setProtectedHeader({ alg: ALGORITHM, kid: env.JWT_KEY_ID, typ: 'JWT' })
    .setSubject(sub)
    .setIssuer(env.JWT_ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(now)
    .setExpirationTime(now + (options.expiresInSec ?? ACCESS_TOKEN_TTL_SEC))
    .sign(keys.privateKey);
}

/** Verifies signature, issuer, audience and expiry. Throws 401 TOKEN_EXPIRED or UNAUTHENTICATED. */
export async function verifyAccessToken(token: string): Promise<AccessClaims> {
  try {
    const { payload } = await jwtVerify(token, keys.publicKey, {
      algorithms: [ALGORITHM],
      issuer: env.JWT_ISSUER,
      audience: AUDIENCE,
    });
    return claimsSchema.parse(payload);
  } catch (err) {
    if (err instanceof joseErrors.JWTExpired) throw AppError.tokenExpired();
    throw AppError.unauthenticated();
  }
}

let jwks: { keys: JWK[] } | undefined;

/** Public keys for /.well-known/jwks.json (realtime gateway and other services verify with these). */
export async function getJwks(): Promise<{ keys: JWK[] }> {
  if (!jwks) {
    const jwk = await exportJWK(keys.publicKey);
    jwks = { keys: [{ ...jwk, kid: env.JWT_KEY_ID, alg: ALGORITHM, use: 'sig' }] };
  }
  return jwks;
}

// ---------------------------------------------------------------------------------------------
// Admin tokens (Module 4). Same key, but their own audiences, so an app token can never call an
// admin route and an admin token can never call an app route.

const ADMIN_AUDIENCE = 'advo360-admin';
/** Short-lived token between the password step and the TOTP step of an admin login. */
const ADMIN_MFA_AUDIENCE = 'advo360-admin-mfa';
export const ADMIN_MFA_TOKEN_TTL_SEC = 5 * 60;

export const ADMIN_ROLES = ['verifier', 'moderator', 'super'] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

export interface AdminClaims {
  sub: string;
  roles: AdminRole[];
  sid: string;
  tv: number;
}

const adminClaimsSchema = z.object({
  sub: z.string().uuid(),
  roles: z.array(z.enum(ADMIN_ROLES)).min(1),
  sid: z.string().uuid(),
  tv: z.number().int().min(0),
});

async function signFor(
  audience: string,
  sub: string,
  claims: Record<string, unknown>,
  ttlSec: number,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT(claims)
    .setProtectedHeader({ alg: ALGORITHM, kid: env.JWT_KEY_ID, typ: 'JWT' })
    .setSubject(sub)
    .setIssuer(env.JWT_ISSUER)
    .setAudience(audience)
    .setIssuedAt(now)
    .setExpirationTime(now + ttlSec)
    .sign(keys.privateKey);
}

async function verifyFor(token: string, audience: string) {
  try {
    const { payload } = await jwtVerify(token, keys.publicKey, {
      algorithms: [ALGORITHM],
      issuer: env.JWT_ISSUER,
      audience,
    });
    return payload;
  } catch (err) {
    if (err instanceof joseErrors.JWTExpired) throw AppError.tokenExpired();
    throw AppError.unauthenticated();
  }
}

export async function signAdminAccessToken(
  claims: AdminClaims,
  options: { expiresInSec?: number } = {},
): Promise<string> {
  const { sub, ...rest } = claims;
  return signFor(ADMIN_AUDIENCE, sub, rest, options.expiresInSec ?? ACCESS_TOKEN_TTL_SEC);
}

export async function verifyAdminAccessToken(token: string): Promise<AdminClaims> {
  const payload = await verifyFor(token, ADMIN_AUDIENCE);
  const parsed = adminClaimsSchema.safeParse(payload);
  if (!parsed.success) throw AppError.unauthenticated();
  return parsed.data;
}

/** Proves the password step passed; carries the token version so a reset cancels it. */
export async function signAdminMfaToken(adminId: string, tv: number): Promise<string> {
  return signFor(ADMIN_MFA_AUDIENCE, adminId, { tv }, ADMIN_MFA_TOKEN_TTL_SEC);
}

export async function verifyAdminMfaToken(token: string): Promise<{ adminId: string; tv: number }> {
  const payload = await verifyFor(token, ADMIN_MFA_AUDIENCE);
  const parsed = z
    .object({ sub: z.string().uuid(), tv: z.number().int().min(0) })
    .safeParse(payload);
  if (!parsed.success) throw AppError.unauthenticated();
  return { adminId: parsed.data.sub, tv: parsed.data.tv };
}
