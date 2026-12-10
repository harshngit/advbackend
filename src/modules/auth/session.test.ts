import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, captureOtps, signUpWithPhone, testDevice } from '../../../tests/helpers/auth.js';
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

const refresh = (refreshToken: string) =>
  request(app).post('/v1/auth/refresh').send({ refreshToken });

/** Log the same account in on a second device. */
async function secondDevice(phone: string, device = testDevice()) {
  await redis.flushdb();
  const sent = await request(app).post('/v1/auth/otp/send').send({ phone, purpose: 'login' });
  const res = await request(app)
    .post('/v1/auth/otp/verify')
    .send({ otpRequestId: sent.body.otpRequestId, code: otpFor(phone), device });
  return res.body as { accessToken: string; refreshToken: string };
}

describe('refresh rotation', () => {
  it('rotates: the old refresh token dies and the new one works', async () => {
    const { refreshToken } = await signUpWithPhone(app, otpFor);

    const first = await refresh(refreshToken);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ expiresIn: 900 });
    expect(first.body.refreshToken).not.toBe(refreshToken);

    const second = await refresh(first.body.refreshToken);
    expect(second.status).toBe(200);
  });

  it('reuse of a rotated token revokes the whole family', async () => {
    const { refreshToken, accessToken } = await signUpWithPhone(app, otpFor);
    const rotated = await refresh(refreshToken);

    const reuse = await refresh(refreshToken);
    expect(reuse.status).toBe(401);

    // The legitimate holder's newer tokens are dead too.
    expect((await refresh(rotated.body.refreshToken)).status).toBe(401);
    expect((await request(app).get('/v1/auth/sessions').set(bearer(accessToken))).status).toBe(401);
  });

  it('rejects malformed refresh tokens with 401', async () => {
    expect((await refresh('rt_nonsense')).status).toBe(401);
  });
});

describe('logout, sessions and devices', () => {
  it('logout ends the session, clears its push token, and is idempotent', async () => {
    const { refreshToken, user } = await signUpWithPhone(app, otpFor, {
      device: testDevice({ pushToken: 'fcm-token-1' }),
    });

    expect((await request(app).post('/v1/auth/logout').send({ refreshToken })).status).toBe(204);
    expect((await refresh(refreshToken)).status).toBe(401);
    expect((await request(app).post('/v1/auth/logout').send({ refreshToken })).status).toBe(204);

    const row = await db
      .selectFrom('sessions')
      .select(['push_token', 'revoke_reason'])
      .where('user_id', '=', user.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ push_token: null, revoke_reason: 'logout' });
  });

  it('lists sessions with the current one marked, and signs another device out immediately', async () => {
    const first = await signUpWithPhone(app, otpFor);
    const second = await secondDevice(first.phone);

    const list = await request(app).get('/v1/auth/sessions').set(bearer(first.accessToken));
    expect(list.body.items).toHaveLength(2);
    expect(list.body.nextCursor).toBeNull();
    const other = list.body.items.find((s: { current: boolean }) => !s.current);

    const del = await request(app)
      .delete(`/v1/auth/sessions/${other.id}`)
      .set(bearer(first.accessToken));
    expect(del.status).toBe(204);

    // The other device's still-unexpired access token is rejected right away.
    const blocked = await request(app).get('/v1/auth/sessions').set(bearer(second.accessToken));
    expect(blocked.status).toBe(401);
  });

  it('a new sign-in on the same device replaces that device session', async () => {
    const device = testDevice();
    const first = await signUpWithPhone(app, otpFor, { device });
    const again = await secondDevice(first.phone, device);

    expect((await refresh(first.refreshToken)).status).toBe(401);
    const list = await request(app).get('/v1/auth/sessions').set(bearer(again.accessToken));
    expect(list.body.items).toHaveLength(1);
  });

  it('PUT /v1/me/devices/:deviceId updates push settings and moves a shared push token', async () => {
    const device = testDevice({ pushToken: 'shared-token' });
    const a = await signUpWithPhone(app, otpFor, { device });
    const deviceB = testDevice();
    const b = await signUpWithPhone(app, otpFor, { device: deviceB });

    const res = await request(app)
      .put(`/v1/me/devices/${deviceB.deviceId}`)
      .set(bearer(b.accessToken))
      .send({
        pushToken: 'shared-token',
        criticalAlertsGranted: true,
        locationPermission: 'always',
      });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      hasPushToken: true,
      criticalAlertsGranted: true,
      locationPermission: 'always',
    });
    const old = await db
      .selectFrom('sessions')
      .select('push_token')
      .where('user_id', '=', a.user.id)
      .executeTakeFirstOrThrow();
    expect(old.push_token).toBeNull();

    const notMine = await request(app)
      .put(`/v1/me/devices/${device.deviceId}`)
      .set(bearer(b.accessToken))
      .send({ pushToken: 'x' });
    expect(notMine.status).toBe(404);
  });
});

describe('DELETE /v1/me', () => {
  it('accepts with 202, signs out everywhere, and a later sign-in cancels the deletion', async () => {
    const { accessToken, refreshToken, phone, user } = await signUpWithPhone(app, otpFor);

    const res = await request(app)
      .delete('/v1/me')
      .set(bearer(accessToken))
      .send({ reason: 'testing' });
    expect(res.status).toBe(202);
    expect((await request(app).get('/v1/auth/sessions').set(bearer(accessToken))).status).toBe(401);
    expect((await refresh(refreshToken)).status).toBe(401);
    const pending = await db
      .selectFrom('users')
      .select('deletion_requested_at')
      .where('id', '=', user.id)
      .executeTakeFirstOrThrow();
    expect(pending.deletion_requested_at).not.toBeNull();

    await secondDevice(phone);
    const restored = await db
      .selectFrom('users')
      .select('deletion_requested_at')
      .where('id', '=', user.id)
      .executeTakeFirstOrThrow();
    expect(restored.deletion_requested_at).toBeNull();
  });
});
