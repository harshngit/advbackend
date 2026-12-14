import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import type { AdminRole } from '../../src/lib/jwt.js';
import { redis } from '../../src/lib/redis.js';
import { totpCode, totpCounter } from '../../src/lib/totp.js';
import { createAdmin } from '../../src/modules/admin-auth/admin-auth.service.js';

export interface TestAdmin {
  id: string;
  email: string;
  password: string;
  secret: string;
  accessToken: string;
  refreshToken: string;
}

/** Creates an admin the way the script does (one-time password), no sign-in. */
export async function createTestAdmin(roles: AdminRole[] = ['verifier'], name = 'Test Admin') {
  const email = `admin-${randomUUID()}@example.com`;
  const { admin, temporaryPassword } = await createAdmin(
    { email, name, roles },
    { adminId: null, ip: null },
  );
  return { id: admin.id, email, password: temporaryPassword };
}

/** The current code; the replay guard for this admin + step is cleared first (setup helper). */
export async function currentCode(adminId: string, secret: string): Promise<string> {
  const step = totpCounter();
  await redis.del(`admin-totp:${adminId}:${step}`);
  return totpCode(secret, step);
}

/** Full sign-in over HTTP: password → (MFA setup) → code → tokens. */
export async function loginAdmin(
  app: Express,
  admin: { id: string; email: string; password: string; secret?: string },
): Promise<TestAdmin> {
  const login = await request(app)
    .post('/v1/admin/auth/login')
    .send({ email: admin.email, password: admin.password });
  if (login.status !== 200)
    throw new Error(`admin login ${login.status}: ${JSON.stringify(login.body)}`);
  let secret = admin.secret;
  if (login.body.mfaSetupRequired) {
    const setup = await request(app)
      .post('/v1/admin/auth/mfa/setup')
      .send({ mfaToken: login.body.mfaToken });
    if (setup.status !== 200) throw new Error(`mfa setup ${setup.status}`);
    secret = setup.body.secret as string;
  }
  if (!secret) throw new Error('no TOTP secret');
  const verify = await request(app)
    .post('/v1/admin/auth/mfa/verify')
    .send({ mfaToken: login.body.mfaToken, code: await currentCode(admin.id, secret) });
  if (verify.status !== 200)
    throw new Error(`mfa verify ${verify.status}: ${JSON.stringify(verify.body)}`);
  return {
    id: admin.id,
    email: admin.email,
    password: admin.password,
    secret,
    accessToken: verify.body.accessToken,
    refreshToken: verify.body.refreshToken,
  };
}

/** Create + sign in. */
export async function signedInAdmin(
  app: Express,
  roles: AdminRole[] = ['verifier'],
  name?: string,
) {
  return loginAdmin(app, await createTestAdmin(roles, name));
}
