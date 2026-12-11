import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, testDevice } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { email } from '../../lib/email.js';
import { redis } from '../../lib/redis.js';

const app = createApp();
let lastEmail: { to: string; subject: string; text: string } | undefined;

beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
  lastEmail = undefined;
  vi.spyOn(email, 'send').mockImplementation(async (m) => {
    lastEmail = m;
  });
});

const linkToken = () => /token=([A-Za-z0-9_-]+)/.exec(lastEmail?.text ?? '')?.[1] as string;

const signup = (overrides: Record<string, unknown> = {}) =>
  request(app)
    .post('/v1/auth/email/signup')
    .send({
      fullName: 'Meera Kulkarni',
      email: 'Meera@Example.com',
      password: 'correct horse battery',
      role: 'advocate',
      device: testDevice(),
      ...overrides,
    });

describe('email sign-up, verification and log-in', () => {
  it('signs up, sends a verification email, and goes to enrolment next', async () => {
    const res = await signup();

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      isNewUser: true,
      next: 'enrolment',
      user: {
        email: 'meera@example.com',
        emailVerified: false,
        fullName: 'Meera Kulkarni',
      },
    });
    expect(lastEmail?.to).toBe('meera@example.com');

    const user = await db
      .selectFrom('users')
      .select('password_hash')
      .where('id', '=', res.body.user.id)
      .executeTakeFirstOrThrow();
    expect(user.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  });

  it('verifies the email from the link, once', async () => {
    const res = await signup();
    const token = linkToken();

    expect((await request(app).post('/v1/auth/email/verify').send({ token })).status).toBe(204);
    const user = await db
      .selectFrom('users')
      .select('email_verified_at')
      .where('id', '=', res.body.user.id)
      .executeTakeFirstOrThrow();
    expect(user.email_verified_at).not.toBeNull();

    const again = await request(app).post('/v1/auth/email/verify').send({ token });
    expect(again.status).toBe(422);
    expect(again.body.error.code).toBe('TOKEN_INVALID');
  });

  it('rejects common / breached passwords and short ones', async () => {
    const breached = await signup({ password: 'password123' });
    expect(breached.status).toBe(422);
    expect(breached.body.error.code).toBe('PASSWORD_BREACHED');

    const short = await signup({ password: 'short' });
    expect(short.status).toBe(400);
    expect(short.body.error.details.fields[0].path).toBe('password');
  });

  it('returns 409 ACCOUNT_EXISTS with the sign-in methods for a taken email', async () => {
    await signup();
    const res = await signup({ email: 'meera@example.com' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'ACCOUNT_EXISTS',
      details: { methods: ['email'] },
    });
  });

  it('logs in with the right password; same 401 for unknown email and wrong password', async () => {
    await signup();
    const ok = await request(app).post('/v1/auth/email/login').send({
      email: 'MEERA@example.com',
      password: 'correct horse battery',
      device: testDevice(),
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ isNewUser: false, next: 'home' });

    const wrong = await request(app)
      .post('/v1/auth/email/login')
      .send({ email: 'meera@example.com', password: 'wrong password!', device: testDevice() });
    const unknown = await request(app)
      .post('/v1/auth/email/login')
      .send({ email: 'nobody@example.com', password: 'wrong password!', device: testDevice() });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(unknown.body.error).toMatchObject({
      code: wrong.body.error.code,
      message: wrong.body.error.message,
    });
  });
});

describe('password reset', () => {
  it('forgot always returns 204 and only emails real accounts', async () => {
    const res = await request(app)
      .post('/v1/auth/password/forgot')
      .send({ email: 'nobody@example.com' });
    expect(res.status).toBe(204);
    expect(lastEmail).toBeUndefined();
  });

  it('resets the password, signs out every device and kills old access tokens', async () => {
    const created = await signup();
    await redis.flushdb(); // clear auth caches between steps for a clean read
    await request(app).post('/v1/auth/password/forgot').send({ email: 'meera@example.com' });
    expect(lastEmail?.subject).toBe('Reset your Advo360 password');

    const reset = await request(app)
      .post('/v1/auth/password/reset')
      .send({ token: linkToken(), newPassword: 'a brand new passphrase' });
    expect(reset.status).toBe(204);

    const oldAccess = await request(app)
      .get('/v1/auth/sessions')
      .set(bearer(created.body.accessToken));
    expect(oldAccess.status).toBe(401);
    const oldRefresh = await request(app)
      .post('/v1/auth/refresh')
      .send({ refreshToken: created.body.refreshToken });
    expect(oldRefresh.status).toBe(401);

    const login = await request(app).post('/v1/auth/email/login').send({
      email: 'meera@example.com',
      password: 'a brand new passphrase',
      device: testDevice(),
    });
    expect(login.status).toBe(200);
  });

  it('a rejected new password does not burn the link', async () => {
    await signup();
    await request(app).post('/v1/auth/password/forgot').send({ email: 'meera@example.com' });
    const token = linkToken();

    const weak = await request(app)
      .post('/v1/auth/password/reset')
      .send({ token, newPassword: 'password123' });
    expect(weak.body.error.code).toBe('PASSWORD_BREACHED');
    const good = await request(app)
      .post('/v1/auth/password/reset')
      .send({ token, newPassword: 'a brand new passphrase' });
    expect(good.status).toBe(204);
  });
});
