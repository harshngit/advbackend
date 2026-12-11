import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { env } from '../config/env.js';
import { AppError } from './errors.js';
import { logger } from './logger.js';

export interface SocialProfile {
  provider: 'google' | 'apple';
  /** Stable provider user id (`sub`). */
  sub: string;
  email: string | null;
  emailVerified: boolean;
  /** Apple "Hide My Email" relay address. */
  isPrivateEmail: boolean;
  name: string | null;
}

const googleJwks = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
// Apple sign-in is disabled for now (see modules/auth/auth.routes.ts).
// const appleJwks = createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys'));

const invalidToken = (provider: string, cause?: unknown) =>
  new AppError(401, 'SOCIAL_TOKEN_INVALID', `${provider} sign-in failed. Please try again.`, {
    cause,
  });

/** Apple sends some booleans as the strings "true" / "false". */
const truthy = (v: unknown) => v === true || v === 'true';
const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : null);

async function verify(
  token: string,
  provider: 'Google' | 'Apple',
  jwks: ReturnType<typeof createRemoteJWKSet>,
  issuer: string | string[],
  audience: string[],
): Promise<JWTPayload> {
  if (audience.length === 0) {
    throw new AppError(503, 'SERVICE_UNAVAILABLE', `${provider} sign-in is not configured.`);
  }
  try {
    const { payload } = await jwtVerify(token, jwks, { issuer, audience, algorithms: ['RS256'] });
    if (!payload.sub) throw new Error('token has no sub');
    return payload;
  } catch (err) {
    logger.info({ err: (err as Error).message, provider }, 'social token rejected');
    throw invalidToken(provider, err);
  }
}

/**
 * Social identity-token checks. Exposed as an object so tests can stub the network calls.
 */
export const socialAuth = {
  /** Google ID token from the app's Google Sign-In; `aud` must be one of our client ids. */
  async verifyGoogle(idToken: string): Promise<SocialProfile> {
    const p = await verify(
      idToken,
      'Google',
      googleJwks,
      ['accounts.google.com', 'https://accounts.google.com'],
      env.GOOGLE_OAUTH_CLIENT_IDS,
    );
    return {
      provider: 'google',
      sub: p.sub as string,
      email: str(p.email)?.toLowerCase() ?? null,
      emailVerified: truthy(p.email_verified),
      isPrivateEmail: false,
      name: str(p.name),
    };
  },

  // Apple sign-in is disabled for now (see modules/auth/auth.routes.ts).
  // /** Apple identity token; `aud` is the bundle id (iOS) or services id (Android / web). */
  // async verifyApple(identityToken: string): Promise<SocialProfile> {
  //   const p = await verify(
  //     identityToken,
  //     'Apple',
  //     appleJwks,
  //     'https://appleid.apple.com',
  //     env.APPLE_SIGNIN_CLIENT_IDS,
  //   );
  //   return {
  //     provider: 'apple',
  //     sub: p.sub as string,
  //     email: str(p.email)?.toLowerCase() ?? null,
  //     emailVerified: truthy(p.email_verified),
  //     isPrivateEmail: truthy(p.is_private_email),
  //     name: null, // Apple only sends the name to the app, on first sign-in
  //   };
  // },
};
