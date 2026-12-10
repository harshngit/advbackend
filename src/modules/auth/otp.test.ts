import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bearer,
  captureOtps,
  nextPhone,
  signUpWithPhone,
  testDevice,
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

const send = (phone: string, purpose: string, headers: Record<string, string> = {}) =>
  request(app).post('/v1/auth/otp/send').set(headers).send({ phone, purpose });

describe('phone OTP sign-up and log-in', () => {
  it('signs up a new advocate: account, profile, session; next = enrolment', async () => {
    const phone = nextPhone();
    const sent = await send(phone, 'signup');
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ resendAfterSec: 30, codeLength: 6 });

    const res = await request(app)
      .post('/v1/auth/otp/verify')
      .send({
        otpRequestId: sent.body.otpRequestId,
        code: otpFor(phone),
        role: 'advocate',
        device: testDevice(),
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      isNewUser: true,
      next: 'enrolment',
      expiresIn: 900,
      user: {
        role: 'advocate',
        phone,
        phoneVerified: true,
        advocateStatus: 'not_started',
        premium: false,
      },
    });
    expect(res.body.refreshToken).toMatch(/^rt_/);

    const profile = await db
      .selectFrom('advocate_profiles')
      .select('status')
      .where('user_id', '=', res.body.user.id)
      .executeTakeFirst();
    expect(profile?.status).toBe('not_started');
    const sessions = await request(app).get('/v1/auth/sessions').set(bearer(res.body.accessToken));
    expect(sessions.status).toBe(200);
    expect(sessions.body.items).toHaveLength(1);
  });

  it('signs up a client (next = permissions) and links cases the advocate invited them to', async () => {
    const advocate = await signUpWithPhone(app, otpFor, { role: 'advocate' });
    const clientPhone = nextPhone();
    const kase = await db
      .insertInto('cases')
      .values({ advocate_id: advocate.user.id, title: 'Mehta v. Mehta', client_phone: clientPhone })
      .returning('id')
      .executeTakeFirstOrThrow();

    const client = await signUpWithPhone(app, otpFor, { role: 'client', phone: clientPhone });

    expect(client.next).toBe('permissions');
    const linked = await db
      .selectFrom('cases')
      .select('client_user_id')
      .where('id', '=', kase.id)
      .executeTakeFirstOrThrow();
    expect(linked.client_user_id).toBe(client.user.id);
  });

  it('normalises the number: "98220 41187" and "+919822041187" are the same account', async () => {
    await signUpWithPhone(app, otpFor, { phone: '+919822041187' });
    const res = await send('98220 41187', 'signup');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PHONE_IN_USE');
  });

  it('logs in an existing user: next = home, isNewUser false', async () => {
    const { phone, user } = await signUpWithPhone(app, otpFor);
    await redis.flushdb(); // skip the 30 s resend window left by sign-up

    const sent = await send(phone, 'login');
    const res = await request(app)
      .post('/v1/auth/otp/verify')
      .send({ otpRequestId: sent.body.otpRequestId, code: otpFor(phone), device: testDevice() });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ isNewUser: false, next: 'home', user: { id: user.id } });
  });

  it('rejects log-in for unknown numbers and sign-up without a role', async () => {
    const unknown = await send(nextPhone(), 'login');
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('ACCOUNT_NOT_FOUND');

    const phone = nextPhone();
    const sent = await send(phone, 'signup');
    const noRole = await request(app)
      .post('/v1/auth/otp/verify')
      .send({ otpRequestId: sent.body.otpRequestId, code: otpFor(phone), device: testDevice() });
    expect(noRole.status).toBe(422);
    expect(noRole.body.error.code).toBe('ROLE_REQUIRED');

    // The code was not consumed by the failed attempt.
    const retry = await request(app)
      .post('/v1/auth/otp/verify')
      .send({
        otpRequestId: sent.body.otpRequestId,
        code: otpFor(phone),
        role: 'client',
        device: testDevice(),
      });
    expect(retry.status).toBe(201);
  });

  it('counts wrong codes, locks after 5, and never accepts the right code afterwards', async () => {
    const phone = nextPhone();
    const sent = await send(phone, 'signup');
    const wrong = otpFor(phone) === '000000' ? '111111' : '000000';
    const attempt = (code: string) =>
      request(app)
        .post('/v1/auth/otp/verify')
        .send({ otpRequestId: sent.body.otpRequestId, code, role: 'client', device: testDevice() });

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
    const phone = nextPhone();
    const sent = await send(phone, 'signup');
    const body = {
      otpRequestId: sent.body.otpRequestId,
      code: otpFor(phone),
      role: 'client',
      device: testDevice(),
    };
    expect((await request(app).post('/v1/auth/otp/verify').send(body)).status).toBe(201);
    const again = await request(app).post('/v1/auth/otp/verify').send(body);
    expect(again.status).toBe(422);
    expect(again.body.error.code).toBe('OTP_EXPIRED');
  });

  it('enforces the 30-second resend window with Retry-After', async () => {
    const phone = nextPhone();
    expect((await send(phone, 'signup')).status).toBe(200);
    const again = await send(phone, 'signup');
    expect(again.status).toBe(429);
    expect(again.body.error.code).toBe('RATE_LIMITED');
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('a newer code replaces the older one', async () => {
    const phone = nextPhone();
    const first = await send(phone, 'signup');
    const firstCode = otpFor(phone);
    await redis.flushdb();
    await send(phone, 'signup');

    const old = await request(app).post('/v1/auth/otp/verify').send({
      otpRequestId: first.body.otpRequestId,
      code: firstCode,
      role: 'client',
      device: testDevice(),
    });
    expect(old.body.error.code).toBe('OTP_EXPIRED');
  });

  it('rejects invalid numbers with VALIDATION_FAILED', async () => {
    const res = await send('12345', 'signup');
    expect(res.status).toBe(400);
    expect(res.body.error.details.fields[0]).toMatchObject({
      path: 'phone',
      message: 'Enter a valid Indian mobile number.',
    });
  });
});
