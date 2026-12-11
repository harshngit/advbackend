import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testDevice } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { createApp } from '../../app.js';
// import { db } from '../../db/kysely.js'; // used by the Apple test below
import { AppError } from '../../lib/errors.js';
import { socialAuth, type SocialProfile } from '../../lib/social.js';

const app = createApp();

const googleProfile: SocialProfile = {
  provider: 'google',
  sub: 'google-sub-123',
  email: 'rohan@gmail.com',
  emailVerified: true,
  isPrivateEmail: false,
  name: 'Rohan Deshpande',
};

beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
});

const google = (body: Record<string, unknown> = {}) =>
  request(app)
    .post('/v1/auth/google')
    .send({ idToken: 'x'.repeat(40), device: testDevice(), ...body });

describe('Google sign-in', () => {
  it('requires a role for a new account, then creates it with next = verify_phone', async () => {
    vi.spyOn(socialAuth, 'verifyGoogle').mockResolvedValue(googleProfile);

    const noRole = await google();
    expect(noRole.status).toBe(422);
    expect(noRole.body.error.code).toBe('ROLE_REQUIRED');

    const created = await google({ role: 'advocate' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      isNewUser: true,
      next: 'verify_phone',
      user: {
        fullName: 'Rohan Deshpande',
        email: 'rohan@gmail.com',
        emailVerified: true,
        advocateStatus: 'not_started',
      },
    });

    const again = await google();
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      isNewUser: false,
      next: 'verify_phone',
      user: { id: created.body.user.id },
    });
  });

  it('returns 409 ACCOUNT_EXISTS when the email belongs to another account', async () => {
    const spy = vi.spyOn(socialAuth, 'verifyGoogle');
    spy.mockResolvedValueOnce({ ...googleProfile, sub: 'google-sub-other' });
    expect((await google({ role: 'advocate' })).status).toBe(201);

    spy.mockResolvedValue(googleProfile);
    const res = await google({ role: 'advocate' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'ACCOUNT_EXISTS',
      details: { methods: ['google'] },
    });
  });

  it('passes through an invalid token as 401 SOCIAL_TOKEN_INVALID', async () => {
    vi.spyOn(socialAuth, 'verifyGoogle').mockRejectedValue(
      new AppError(401, 'SOCIAL_TOKEN_INVALID', 'Google sign-in failed. Please try again.'),
    );
    const res = await google({ role: 'client' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('SOCIAL_TOKEN_INVALID');
  });
});

describe('Apple sign-in (disabled)', () => {
  it('is not served', async () => {
    const res = await request(app)
      .post('/v1/auth/apple')
      .send({ identityToken: 'x'.repeat(40), authorizationCode: 'c0de', device: testDevice() });
    expect(res.status).toBe(404);
  });
});

// Re-enable with the Apple route (see auth.routes.ts); `verifyApple` is commented out in lib/social.ts.
// describe('Apple sign-in', () => {
//   it('uses the name from the first sign-in and stores the Apple sub', async () => {
//     vi.spyOn(socialAuth, 'verifyApple').mockResolvedValue({
//       provider: 'apple',
//       sub: '001234.abcdef.0001',
//       email: 'x7k2@privaterelay.appleid.com',
//       emailVerified: true,
//       isPrivateEmail: true,
//       name: null,
//     });
//
//     const res = await request(app)
//       .post('/v1/auth/apple')
//       .send({
//         identityToken: 'x'.repeat(40),
//         authorizationCode: 'c0de',
//         fullName: 'Sana Shaikh',
//         role: 'client',
//         device: testDevice({ platform: 'ios' }),
//       });
//
//     expect(res.status).toBe(201);
//     expect(res.body.user).toMatchObject({
//       fullName: 'Sana Shaikh',
//       email: 'x7k2@privaterelay.appleid.com',
//     });
//     const identity = await db
//       .selectFrom('auth_identities')
//       .select(['provider', 'provider_uid'])
//       .where('user_id', '=', res.body.user.id)
//       .executeTakeFirstOrThrow();
//     expect(identity).toEqual({ provider: 'apple', provider_uid: '001234.abcdef.0001' });
//   });
// });
