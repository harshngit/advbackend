import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, testDevice } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { email } from '../../lib/email.js';
import { redis } from '../../lib/redis.js';

const app = createApp();
const emailSpy = () => vi.spyOn(email, 'send');

beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
});

const signup = (overrides: Record<string, unknown> = {}) =>
  request(app)
    .post('/v1/auth/signup')
    .send({
      fullName: 'Meera Kulkarni',
      email: 'Meera@Example.com',
      phone: '9822041187',
      password: 'correct horse battery',
      role: 'advocate',
      device: testDevice(),
      ...overrides,
    });

const login = (identifier: string, password = 'correct horse battery') =>
  request(app).post('/v1/auth/login').send({ identifier, password, device: testDevice() });

describe('sign-up', () => {
  it('creates the account with email + phone, no verification email, next = enrolment', async () => {
    const sent = emailSpy();
    const res = await signup();

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      isNewUser: true,
      next: 'enrolment',
      user: {
        email: 'meera@example.com',
        phone: '+919822041187',
        fullName: 'Meera Kulkarni',
      },
    });
    expect(sent).not.toHaveBeenCalled();

    const user = await db
      .selectFrom('users')
      .select(['password_hash', 'phone_e164'])
      .where('id', '=', res.body.user.id)
      .executeTakeFirstOrThrow();
    expect(user.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(user.phone_e164).toBe('+919822041187');
  });

  it('requires both email and phone', async () => {
    const noPhone = await signup({ phone: undefined });
    expect(noPhone.status).toBe(400);
    expect(noPhone.body.error.details.fields[0].path).toBe('phone');

    const noEmail = await signup({ email: undefined });
    expect(noEmail.status).toBe(400);
    expect(noEmail.body.error.details.fields[0].path).toBe('email');
  });

  it('accepts only a 10-digit mobile number starting 6-9', async () => {
    for (const phone of ['98220411', '98220411870', '1234567890', '+919822041187', '98220-41187']) {
      const res = await signup({ phone });
      expect(res.status, phone).toBe(400);
      expect(res.body.error.details.fields[0].path).toBe('phone');
    }
  });

  it('keeps phone numbers unique: 409 PHONE_IN_USE', async () => {
    expect((await signup()).status).toBe(201);
    const res = await signup({ email: 'someone.else@example.com' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PHONE_IN_USE');
  });

  it('returns 409 ACCOUNT_EXISTS for a taken email', async () => {
    await signup();
    const res = await signup({ email: 'meera@example.com', phone: '9822041188' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'ACCOUNT_EXISTS',
      details: { methods: ['email', 'phone'] },
    });
  });

  it('rejects common / breached passwords and short ones', async () => {
    const breached = await signup({ password: 'password123' });
    expect(breached.status).toBe(422);
    expect(breached.body.error.code).toBe('PASSWORD_BREACHED');

    const short = await signup({ password: 'short' });
    expect(short.status).toBe(400);
    expect(short.body.error.details.fields[0].path).toBe('password');
  });
});

describe('log-in', () => {
  it('logs in with the email or the phone number', async () => {
    const created = await signup();

    const byEmail = await login('MEERA@example.com');
    expect(byEmail.status).toBe(200);
    expect(byEmail.body).toMatchObject({
      isNewUser: false,
      next: 'home',
      user: { id: created.body.user.id },
    });

    const byPhone = await login('9822041187');
    expect(byPhone.status).toBe(200);
    expect(byPhone.body.user.id).toBe(created.body.user.id);
  });

  it('gives the same 401 for an unknown account and a wrong password', async () => {
    await signup();
    const wrong = await login('9822041187', 'wrong password!');
    const unknownEmail = await login('nobody@example.com', 'wrong password!');
    const unknownPhone = await login('9000000000', 'wrong password!');

    for (const res of [wrong, unknownEmail, unknownPhone]) {
      expect(res.status).toBe(401);
      expect(res.body.error).toMatchObject({
        code: 'INVALID_CREDENTIALS',
        message: wrong.body.error.message,
      });
    }
  });
});

describe('password reset (no email / SMS)', () => {
  const forgot = (identifier: string) =>
    request(app).post('/v1/auth/password/forgot').send({ identifier });

  it('answers 404 ACCOUNT_NOT_FOUND when nothing matches, and sends nothing', async () => {
    const sent = emailSpy();
    const res = await forgot('nobody@example.com');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('ACCOUNT_NOT_FOUND');
    expect((await forgot('9000000000')).status).toBe(404);
    expect(sent).not.toHaveBeenCalled();
  });

  it('by phone: yes + token → new password → old sessions die → log in with new password', async () => {
    const created = await signup();
    await redis.flushdb(); // clear auth caches between steps for a clean read

    const found = await forgot('9822041187');
    expect(found.status).toBe(200);
    expect(found.body).toMatchObject({ accountFound: true, resetToken: expect.any(String) });

    const reset = await request(app)
      .post('/v1/auth/password/reset')
      .send({ resetToken: found.body.resetToken, newPassword: 'a brand new passphrase' });
    expect(reset.status).toBe(204);

    const oldAccess = await request(app)
      .get('/v1/auth/sessions')
      .set(bearer(created.body.accessToken));
    expect(oldAccess.status).toBe(401);
    expect((await login('meera@example.com')).status).toBe(401);
    expect((await login('meera@example.com', 'a brand new passphrase')).status).toBe(200);

    // The token is single use.
    const again = await request(app)
      .post('/v1/auth/password/reset')
      .send({ resetToken: found.body.resetToken, newPassword: 'yet another passphrase' });
    expect(again.status).toBe(422);
    expect(again.body.error.code).toBe('TOKEN_INVALID');
  });

  it('by email works too, and a rejected new password does not burn the token', async () => {
    await signup();
    const { resetToken } = (await forgot('Meera@Example.com')).body;

    const weak = await request(app)
      .post('/v1/auth/password/reset')
      .send({ resetToken, newPassword: 'password123' });
    expect(weak.body.error.code).toBe('PASSWORD_BREACHED');

    const good = await request(app)
      .post('/v1/auth/password/reset')
      .send({ resetToken, newPassword: 'a brand new passphrase' });
    expect(good.status).toBe(204);
  });

  it('a newer forgot request cancels the older token', async () => {
    await signup();
    const first = (await forgot('9822041187')).body.resetToken;
    const second = (await forgot('9822041187')).body.resetToken;

    const old = await request(app)
      .post('/v1/auth/password/reset')
      .send({ resetToken: first, newPassword: 'a brand new passphrase' });
    expect(old.status).toBe(422);
    const fresh = await request(app)
      .post('/v1/auth/password/reset')
      .send({ resetToken: second, newPassword: 'a brand new passphrase' });
    expect(fresh.status).toBe(204);
  });
});
