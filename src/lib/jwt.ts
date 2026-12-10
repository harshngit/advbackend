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
