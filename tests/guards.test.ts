import express from 'express';
import { createLocalJWKSet, jwtVerify } from 'jose';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { db } from '../src/db/kysely.js';
import { asyncHandler, sendResource } from '../src/lib/http.js';
import { signAccessToken } from '../src/lib/jwt.js';
import { allow, authenticate, requireAuth } from '../src/middleware/auth.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { refreshAuthState } from '../src/modules/auth/auth.cache.js';
import { bearer, captureOtps, setAdvocateStatus, signUpWithPhone } from './helpers/auth.js';
import { resetState } from './helpers/db.js';

const app = createApp();

// A small app exercising the guards the way module routes will use them.
const guarded = express();
const echo = asyncHandler(async (req, res) => sendResource(res, requireAuth(req)));
guarded.get('/any', authenticate(), echo);
guarded.get('/verified', authenticate(), allow(['advocate'], { verified: true }), echo);
guarded.get(
  '/premium',
  authenticate(),
  allow(['advocate'], { verified: true, premium: true }),
  echo,
);
guarded.get('/clients', authenticate(), allow(['client']), echo);
guarded.post('/sos', authenticate({ refreshTokenFallback: true }), echo);
guarded.use(errorHandler);

let otpFor: (phone: string) => string;

beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
  otpFor = captureOtps();
});

/** Fresh tokens after changing the user's state (claims are read at issue time). */
async function reissue(refreshToken: string) {
  const res = await request(app).post('/v1/auth/refresh').send({ refreshToken });
  return res.body as { accessToken: string; refreshToken: string };
}

describe('authenticate()', () => {
  it('401 UNAUTHENTICATED without a token or with garbage', async () => {
    const none = await request(guarded).get('/any');
    expect(none.status).toBe(401);
    expect(none.body.error.code).toBe('UNAUTHENTICATED');
    expect((await request(guarded).get('/any').set(bearer('not.a.jwt'))).status).toBe(401);
  });

  it('401 TOKEN_EXPIRED for an expired token', async () => {
    const { user } = await signUpWithPhone(app, otpFor);
    const session = await db
      .selectFrom('sessions')
      .select('id')
      .where('user_id', '=', user.id)
      .executeTakeFirstOrThrow();
    const expired = await signAccessToken(
      {
        sub: user.id,
        role: 'advocate',
        advStatus: 'not_started',
        premium: false,
        sid: session.id,
        tv: 0,
      },
      { expiresInSec: -10 },
    );
    const res = await request(guarded).get('/any').set(bearer(expired));
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('TOKEN_EXPIRED');
  });

  it('sets req.auth from the token claims', async () => {
    const { accessToken, user } = await signUpWithPhone(app, otpFor);
    const res = await request(guarded).get('/any').set(bearer(accessToken));
    expect(res.body).toMatchObject({
      userId: user.id,
      role: 'advocate',
      advStatus: 'not_started',
      premium: false,
      via: 'access_token',
    });
  });

  it('suspension takes effect immediately (403 ACCOUNT_SUSPENDED)', async () => {
    const { accessToken, user } = await signUpWithPhone(app, otpFor);
    await db.updateTable('users').set({ status: 'suspended' }).where('id', '=', user.id).execute();
    await refreshAuthState(user.id);

    const res = await request(guarded).get('/any').set(bearer(accessToken));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ACCOUNT_SUSPENDED');
  });
});

describe('allow()', () => {
  it('gates on role, verification and Premium', async () => {
    const advocate = await signUpWithPhone(app, otpFor, { role: 'advocate' });

    const unverified = await request(guarded).get('/verified').set(bearer(advocate.accessToken));
    expect(unverified.status).toBe(403);
    expect(unverified.body.error.code).toBe('ADVOCATE_NOT_VERIFIED');

    await setAdvocateStatus(advocate.user.id, 'verified');
    const verified = await reissue(advocate.refreshToken);
    expect((await request(guarded).get('/verified').set(bearer(verified.accessToken))).status).toBe(
      200,
    );

    const noPremium = await request(guarded).get('/premium').set(bearer(verified.accessToken));
    expect(noPremium.body.error.code).toBe('PREMIUM_REQUIRED');

    await db
      .insertInto('subscriptions')
      .values({
        user_id: advocate.user.id,
        product_id: 'premium_yearly',
        store: 'play',
        original_txn_id: 'GPA.1234',
        status: 'active',
        current_period_end: new Date(Date.now() + 86_400_000),
      })
      .execute();
    const premium = await reissue(verified.refreshToken);
    expect((await request(guarded).get('/premium').set(bearer(premium.accessToken))).status).toBe(
      200,
    );

    const wrongRole = await request(guarded).get('/clients').set(bearer(premium.accessToken));
    expect(wrongRole.status).toBe(403);
    expect(wrongRole.body.error.code).toBe('FORBIDDEN');
  });
});

describe('SOS exemption (X-Refresh-Token)', () => {
  it('accepts a valid refresh token when the access token has expired, without rotating it', async () => {
    const { refreshToken, user } = await signUpWithPhone(app, otpFor);
    const session = await db
      .selectFrom('sessions')
      .select('id')
      .where('user_id', '=', user.id)
      .executeTakeFirstOrThrow();
    const expired = await signAccessToken(
      {
        sub: user.id,
        role: 'advocate',
        advStatus: 'not_started',
        premium: false,
        sid: session.id,
        tv: 0,
      },
      { expiresInSec: -10 },
    );

    const res = await request(guarded)
      .post('/sos')
      .set(bearer(expired))
      .set('X-Refresh-Token', refreshToken);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ userId: user.id, via: 'refresh_token' });

    // Still usable for a normal refresh afterwards.
    expect((await request(app).post('/v1/auth/refresh').send({ refreshToken })).status).toBe(200);
  });

  it('is only honoured where enabled', async () => {
    const { refreshToken } = await signUpWithPhone(app, otpFor);
    const res = await request(guarded).get('/any').set('X-Refresh-Token', refreshToken);
    expect(res.status).toBe(401);
  });
});

describe('JWKS', () => {
  it('publishes the key that verifies access tokens', async () => {
    const { accessToken } = await signUpWithPhone(app, otpFor);
    const res = await request(app).get('/.well-known/jwks.json');
    expect(res.status).toBe(200);
    expect(res.body.keys[0]).toMatchObject({
      kty: 'OKP',
      crv: 'Ed25519',
      alg: 'EdDSA',
      kid: 'test',
      use: 'sig',
    });

    const { payload, protectedHeader } = await jwtVerify(accessToken, createLocalJWKSet(res.body));
    expect(protectedHeader.kid).toBe('test');
    expect(payload).toMatchObject({ role: 'advocate', advStatus: 'not_started', premium: false });
    expect(payload.exp! - payload.iat!).toBe(900);
  });
});
