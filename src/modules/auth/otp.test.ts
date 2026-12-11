import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bearer,
  captureOtps,
  nextPhone,
  signUpWithGoogle,
} from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { redis } from '../../lib/redis.js';

const app = createApp();
let otpFor: (phone: string) => string;

beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
  otpFor = captureOtps();
});

const send = (accessToken: string | null, phone: string, purpose = 'verify_phone') =>
  request(app)
    .post('/v1/auth/otp/send')
    .set(accessToken ? bearer(accessToken) : {})
    .send({ phone, purpose });

const verify = (accessToken: string, otpRequestId: string, code: string) =>
  request(app)
    .post('/v1/auth/otp/verify')
    .set(bearer(accessToken))
    .send({ otpRequestId, code });

describe('phone verification after Google sign-up', () => {
  it('verifies the number on the signed-in account; advocate goes on to enrolment', async () => {
    const { accessToken, refreshToken, user, next } = await signUpWithGoogle(app, {
      role: 'advocate',
    });
    expect(next).toBe('verify_phone');

    const phone = nextPhone();
    const sent = await send(accessToken, phone);
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ resendAfterSec: 30, codeLength: 6 });

    const res = await verify(accessToken, sent.body.otpRequestId, otpFor(phone));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      isNewUser: false,
      next: 'enrolment',
      user: { id: user.id, phone, phoneVerified: true },
    });
    expect(res.body.refreshToken).toMatch(/^rt_/);
    expect(res.body.refreshToken).not.toBe(refreshToken);

    const identity = await db
      .selectFrom('auth_identities')
      .select('provider_uid')
      .where('user_id', '=', user.id)
      .where('provider', '=', 'phone')
      .executeTakeFirstOrThrow();
    expect(identity.provider_uid).toBe(phone);
  });

  it('links cases the advocate invited a client to (next = permissions)', async () => {
    const advocate = await signUpWithGoogle(app, { role: 'advocate' });
    const clientPhone = nextPhone();
    const kase = await db
      .insertInto('cases')
      .values({ advocate_id: advocate.user.id, title: 'Mehta v. Mehta', client_phone: clientPhone })
      .returning('id')
      .executeTakeFirstOrThrow();

    const client = await signUpWithGoogle(app, { role: 'client' });
    const sent = await send(client.accessToken, clientPhone);
    const res = await verify(client.accessToken, sent.body.otpRequestId, otpFor(clientPhone));

    expect(res.body.next).toBe('permissions');
    const linked = await db
      .selectFrom('cases')
      .select('client_user_id')
      .where('id', '=', kase.id)
      .executeTakeFirstOrThrow();
    expect(linked.client_user_id).toBe(client.user.id);
  });

  it('requires a signed-in user', async () => {
    const res = await send(null, nextPhone());
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('no longer accepts phone sign-up or log-in', async () => {
    const { accessToken } = await signUpWithGoogle(app);
    for (const purpose of ['signup', 'login']) {
      const res = await send(accessToken, nextPhone(), purpose);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('normalises the number: "98220 41187" is taken once "+919822041187" is verified', async () => {
    const first = await signUpWithGoogle(app);
    const sent = await send(first.accessToken, '+919822041187');
    await verify(first.accessToken, sent.body.otpRequestId, otpFor('+919822041187'));

    const second = await signUpWithGoogle(app);
    const res = await send(second.accessToken, '98220 41187');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PHONE_IN_USE');
  });

  it('refuses to send once the number is verified', async () => {
    const { accessToken } = await signUpWithGoogle(app);
    const phone = nextPhone();
    const sent = await send(accessToken, phone);
    await verify(accessToken, sent.body.otpRequestId, otpFor(phone));
    await redis.flushdb();

    const again = await send(accessToken, nextPhone());
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('PHONE_ALREADY_VERIFIED');
  });

  it("can't use another user's code", async () => {
    const owner = await signUpWithGoogle(app);
    const other = await signUpWithGoogle(app);
    const phone = nextPhone();
    const sent = await send(owner.accessToken, phone);

    const res = await verify(other.accessToken, sent.body.otpRequestId, otpFor(phone));
    expect(res.status).toBe(401);
  });

  it('counts wrong codes, locks after 5, and never accepts the right code afterwards', async () => {
    const { accessToken } = await signUpWithGoogle(app);
    const phone = nextPhone();
    const sent = await send(accessToken, phone);
    const wrong = otpFor(phone) === '000000' ? '111111' : '000000';
    const attempt = (code: string) => verify(accessToken, sent.body.otpRequestId, code);

    const first = await attempt(wrong);
    expect(first.status).toBe(422);
    expect(first.body.error).toMatchObject({ code: 'OTP_INVALID', details: { attemptsLeft: 4 } });
    expect(first.body.error.message).toBe('The code is incorrect. 4 attempts left.');

    for (let i = 0; i < 3; i++) await attempt(wrong);
    const fifth = await attempt(wrong);
    expect(fifth.body.error.code).toBe('OTP_LOCKED');

    const right = await attempt(otpFor(phone));
    expect(right.status).toBe(422);
    expect(right.body.error.code).toBe('OTP_LOCKED');
  });

  it('codes are single use', async () => {
    const { accessToken } = await signUpWithGoogle(app);
    const phone = nextPhone();
    const sent = await send(accessToken, phone);
    const first = await verify(accessToken, sent.body.otpRequestId, otpFor(phone));
    expect(first.status).toBe(200);

    const again = await verify(first.body.accessToken, sent.body.otpRequestId, otpFor(phone));
    expect(again.status).toBe(422);
    expect(again.body.error.code).toBe('OTP_EXPIRED');
  });

  it('enforces the 30-second resend window with Retry-After', async () => {
    const { accessToken } = await signUpWithGoogle(app);
    const phone = nextPhone();
    expect((await send(accessToken, phone)).status).toBe(200);
    const again = await send(accessToken, phone);
    expect(again.status).toBe(429);
    expect(again.body.error.code).toBe('RATE_LIMITED');
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('a newer code replaces the older one', async () => {
    const { accessToken } = await signUpWithGoogle(app);
    const phone = nextPhone();
    const first = await send(accessToken, phone);
    const firstCode = otpFor(phone);
    await redis.flushdb();
    await send(accessToken, phone);

    const old = await verify(accessToken, first.body.otpRequestId, firstCode);
    expect(old.body.error.code).toBe('OTP_EXPIRED');
  });

  it('rejects invalid numbers with VALIDATION_FAILED', async () => {
    const { accessToken } = await signUpWithGoogle(app);
    const res = await send(accessToken, '12345');
    expect(res.status).toBe(400);
    expect(res.body.error.details.fields[0]).toMatchObject({
      path: 'phone',
      message: 'Enter a valid Indian mobile number.',
    });
  });
});
