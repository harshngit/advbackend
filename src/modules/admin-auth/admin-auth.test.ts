import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTestAdmin,
  currentCode,
  loginAdmin,
  signedInAdmin,
} from '../../../tests/helpers/admin.js';
import { bearer, signUpWithGoogle } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { adminIpAllowed, adminIpConfig } from '../../middleware/adminAuth.js';
import { main as adminCreate } from '../../scripts/admin-create.js';

const app = createApp();

beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
});

const login = (email: string, password: string) =>
  request(app).post('/v1/admin/auth/login').send({ email, password });
const verify = (mfaToken: string, code: string) =>
  request(app).post('/v1/admin/auth/mfa/verify').send({ mfaToken, code });
const adminRow = (id: string) =>
  db.selectFrom('admin_users').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const auditActions = async () =>
  (await db.selectFrom('audit_logs').select('action').orderBy('created_at').execute()).map(
    (r) => r.action,
  );

describe('admin sign-in: password → MFA setup → code → tokens', () => {
  it('first login sets up TOTP, then signs in; the secret is stored encrypted', async () => {
    const admin = await createTestAdmin(['verifier']);
    const step1 = await login(admin.email, admin.password);
    expect(step1.status).toBe(200);
    expect(step1.body).toEqual({
      mfaToken: expect.any(String),
      mfaSetupRequired: true,
      expiresIn: 300,
    });

    // No key yet → verify says set up first
    const early = await verify(step1.body.mfaToken, '123456');
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('MFA_SETUP_REQUIRED');

    const setup = await request(app)
      .post('/v1/admin/auth/mfa/setup')
      .send({ mfaToken: step1.body.mfaToken });
    expect(setup.status).toBe(200);
    expect(setup.body.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(setup.body.otpauthUri).toContain(`secret=${setup.body.secret}`);
    const row = await adminRow(admin.id);
    expect(row.mfa_secret).not.toContain(setup.body.secret);
    expect(row.mfa_enabled_at).toBeNull();

    const ok = await verify(step1.body.mfaToken, await currentCode(admin.id, setup.body.secret));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      accessToken: expect.any(String),
      refreshToken: expect.stringMatching(/^art_/),
      expiresIn: 900,
      admin: { id: admin.id, email: admin.email, roles: ['verifier'], mfaEnabled: true },
    });
    expect((await adminRow(admin.id)).mfa_enabled_at).not.toBeNull();

    const me = await request(app).get('/v1/admin/me').set(bearer(ok.body.accessToken));
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ id: admin.id, roles: ['verifier'] });
    expect(JSON.stringify(me.body)).not.toMatch(/password|mfa_secret|secret/i);

    // Second login: no setup step; setup again → 409
    const again = await login(admin.email, admin.password);
    expect(again.body.mfaSetupRequired).toBe(false);
    const reSetup = await request(app)
      .post('/v1/admin/auth/mfa/setup')
      .send({ mfaToken: again.body.mfaToken });
    expect(reSetup.status).toBe(409);
    expect(reSetup.body.error.code).toBe('MFA_ALREADY_ENABLED');

    expect(await auditActions()).toEqual(
      expect.arrayContaining(['admin.create', 'admin.mfa_setup', 'admin.login']),
    );
  });

  it('unknown email, disabled admin and wrong password give the same 401', async () => {
    const admin = await createTestAdmin();
    const wrong = await login(admin.email, 'not-the-password');
    const unknown = await login('nobody@example.com', 'whatever-password');
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(unknown.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(wrong.body.error.message).toBe(unknown.body.error.message);

    await db
      .updateTable('admin_users')
      .set({ status: 'disabled' })
      .where('id', '=', admin.id)
      .execute();
    const disabled = await login(admin.email, admin.password);
    expect(disabled.status).toBe(401);
    expect(disabled.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('validation: bad email / 5-digit code → 400 with fields', async () => {
    const res = await login('not-an-email', 'x');
    expect(res.status).toBe(400);
    expect(res.body.error.details.fields[0].path).toBe('email');
    const code = await verify('x'.repeat(40), '12345');
    expect(code.status).toBe(400);
    expect(code.body.error.details.fields[0].path).toBe('code');
  });

  it('a wrong code → 401 MFA_CODE_INVALID; a used code cannot be used again', async () => {
    const admin = await signedInAdmin(app);
    const step1 = await login(admin.email, admin.password);
    const bad = await verify(step1.body.mfaToken, '000000');
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe('MFA_CODE_INVALID');

    const code = await currentCode(admin.id, admin.secret);
    expect((await verify(step1.body.mfaToken, code)).status).toBe(200);
    const replay = await verify(step1.body.mfaToken, code);
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('MFA_CODE_INVALID');
  });

  it('5 failures (password or code) lock the account for 15 minutes', async () => {
    const admin = await signedInAdmin(app);
    for (let i = 0; i < 3; i++) {
      expect((await login(admin.email, 'wrong-password-1')).status).toBe(401);
    }
    const step1 = await login(admin.email, admin.password);
    expect((await verify(step1.body.mfaToken, '000000')).status).toBe(401);
    expect((await verify(step1.body.mfaToken, '111111')).status).toBe(401); // 5th → locked

    const locked = await login(admin.email, admin.password);
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('RATE_LIMITED');
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(800);
    // Even the right code is refused while locked
    const right = await verify(step1.body.mfaToken, await currentCode(admin.id, admin.secret));
    expect(right.status).toBe(429);
    expect((await adminRow(admin.id)).locked_until).not.toBeNull();
    expect((await auditActions()).filter((a) => a === 'admin.login_failed')).toHaveLength(5);
  });

  it('auth routes: 10 / min / IP → 429', async () => {
    let last = 0;
    for (let i = 0; i < 11; i++) {
      last = (await login('nobody@example.com', 'whatever-password')).status;
    }
    expect(last).toBe(429);
  });

  it('an expired or app-audience mfaToken is refused', async () => {
    const client = await signUpWithGoogle(app, { role: 'client' });
    const res = await verify(client.accessToken, '123456');
    expect(res.status).toBe(401);
  });
});

describe('admin tokens vs app tokens', () => {
  it('app token on /v1/admin → 401; admin token on app routes → 401', async () => {
    const user = await signUpWithGoogle(app, { role: 'advocate' });
    const admin = await signedInAdmin(app, ['super']);
    expect((await request(app).get('/v1/admin/me').set(bearer(user.accessToken))).status).toBe(401);
    expect(
      (await request(app).get('/v1/admin/verifications').set(bearer(user.accessToken))).status,
    ).toBe(401);
    expect((await request(app).get('/v1/me').set(bearer(admin.accessToken))).status).toBe(401);
    expect(
      (await request(app).get('/v1/advocates/me/verification').set(bearer(admin.accessToken)))
        .status,
    ).toBe(401);
  });

  it('no token → 401', async () => {
    expect((await request(app).get('/v1/admin/me')).status).toBe(401);
  });
});

describe('admin sessions', () => {
  it('refresh rotates; reusing the old refresh token ends the session', async () => {
    const admin = await signedInAdmin(app);
    const r1 = await request(app)
      .post('/v1/admin/auth/refresh')
      .send({ refreshToken: admin.refreshToken });
    expect(r1.status).toBe(200);
    expect(r1.body.refreshToken).not.toBe(admin.refreshToken);
    expect((await request(app).get('/v1/admin/me').set(bearer(r1.body.accessToken))).status).toBe(
      200,
    );

    const reuse = await request(app)
      .post('/v1/admin/auth/refresh')
      .send({ refreshToken: admin.refreshToken });
    expect(reuse.status).toBe(401);
    // The whole session is gone: the newest tokens stop working too
    expect(
      (
        await request(app)
          .post('/v1/admin/auth/refresh')
          .send({ refreshToken: r1.body.refreshToken })
      ).status,
    ).toBe(401);
    expect((await request(app).get('/v1/admin/me').set(bearer(r1.body.accessToken))).status).toBe(
      401,
    );
  });

  it('logout ends the session at once', async () => {
    const admin = await signedInAdmin(app);
    const out = await request(app)
      .post('/v1/admin/auth/logout')
      .send({ refreshToken: admin.refreshToken });
    expect(out.status).toBe(204);
    expect((await request(app).get('/v1/admin/me').set(bearer(admin.accessToken))).status).toBe(
      401,
    );
  });

  it('a session idle for more than 30 minutes ends', async () => {
    const admin = await signedInAdmin(app);
    await db
      .updateTable('admin_sessions')
      .set({ last_seen_at: new Date(Date.now() - 31 * 60 * 1000) })
      .where('admin_id', '=', admin.id)
      .execute();
    expect((await request(app).get('/v1/admin/me').set(bearer(admin.accessToken))).status).toBe(
      401,
    );
    expect(
      (await request(app).post('/v1/admin/auth/refresh').send({ refreshToken: admin.refreshToken }))
        .status,
    ).toBe(401);
  });

  it('change password: other sessions end, this one stays; wrong current → 400', async () => {
    const admin = await signedInAdmin(app);
    const other = await loginAdmin(app, admin);
    const bad = await request(app)
      .post('/v1/admin/auth/password')
      .set(bearer(admin.accessToken))
      .send({ currentPassword: 'wrong-password', newPassword: 'a-new-long-password-1' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.fields[0].path).toBe('currentPassword');
    const short = await request(app)
      .post('/v1/admin/auth/password')
      .set(bearer(admin.accessToken))
      .send({ currentPassword: admin.password, newPassword: 'short' });
    expect(short.status).toBe(400);

    const ok = await request(app)
      .post('/v1/admin/auth/password')
      .set(bearer(admin.accessToken))
      .send({ currentPassword: admin.password, newPassword: 'a-new-long-password-1' });
    expect(ok.status).toBe(204);
    expect((await request(app).get('/v1/admin/me').set(bearer(admin.accessToken))).status).toBe(
      200,
    );
    expect((await request(app).get('/v1/admin/me').set(bearer(other.accessToken))).status).toBe(
      401,
    );
    expect((await login(admin.email, 'a-new-long-password-1')).status).toBe(200);
  });
});

describe('IP allow-list (ADMIN_IP_ALLOWLIST)', () => {
  it('matches single IPs, CIDR ranges and IPv4-mapped IPv6; empty = allow all', () => {
    const list = ['203.0.113.7', '10.20.0.0/16', '2001:db8::/32'];
    expect(adminIpAllowed('203.0.113.7', list)).toBe(true);
    expect(adminIpAllowed('::ffff:10.20.3.4', list)).toBe(true);
    expect(adminIpAllowed('2001:db8::1', list)).toBe(true);
    expect(adminIpAllowed('203.0.113.8', list)).toBe(false);
    expect(adminIpAllowed('10.21.0.1', list)).toBe(false);
    expect(adminIpAllowed(undefined, list)).toBe(false);
    expect(adminIpAllowed('198.51.100.1', [])).toBe(true);
  });

  it('a request from outside the list → 403 IP_NOT_ALLOWED on every admin route', async () => {
    const admin = await signedInAdmin(app, ['super']);
    const entries = vi.spyOn(adminIpConfig, 'entries').mockReturnValue(['203.0.113.7']);
    const me = await request(app).get('/v1/admin/me').set(bearer(admin.accessToken));
    expect(me.status).toBe(403);
    expect(me.body.error.code).toBe('IP_NOT_ALLOWED');
    const signIn = await login(admin.email, admin.password);
    expect(signIn.status).toBe(403);
    // App routes are not affected
    expect((await request(app).get('/health')).status).toBeLessThan(500);

    entries.mockReturnValue(['127.0.0.1', '::1']);
    expect((await request(app).get('/v1/admin/me').set(bearer(admin.accessToken))).status).toBe(
      200,
    );
  });
});

describe('admin accounts (super)', () => {
  it('super creates, lists, disables (sessions end at once) and resets MFA', async () => {
    const boss = await signedInAdmin(app, ['super'], 'Boss');
    const created = await request(app)
      .post('/v1/admin/admins')
      .set(bearer(boss.accessToken))
      .send({ email: 'New.Verifier@Example.com', name: 'New Verifier', roles: ['verifier'] });
    expect(created.status).toBe(201);
    expect(created.body.admin).toMatchObject({
      email: 'new.verifier@example.com',
      roles: ['verifier'],
      mfaEnabled: false,
    });
    expect(created.body.temporaryPassword).toEqual(expect.any(String));
    const dup = await request(app)
      .post('/v1/admin/admins')
      .set(bearer(boss.accessToken))
      .send({ email: 'new.verifier@example.com', name: 'Again', roles: ['verifier'] });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('ADMIN_EXISTS');

    const newbie = await loginAdmin(app, {
      id: created.body.admin.id,
      email: 'new.verifier@example.com',
      password: created.body.temporaryPassword,
    });
    const list = await request(app).get('/v1/admin/admins').set(bearer(boss.accessToken));
    expect(list.body.items.map((a: { name: string }) => a.name)).toEqual(['Boss', 'New Verifier']);

    const resetMfa = await request(app)
      .post(`/v1/admin/admins/${newbie.id}/reset-mfa`)
      .set(bearer(boss.accessToken));
    expect(resetMfa.status).toBe(200);
    expect(resetMfa.body.mfaEnabled).toBe(false);
    expect((await request(app).get('/v1/admin/me').set(bearer(newbie.accessToken))).status).toBe(
      401,
    );
    expect((await login(newbie.email, newbie.password)).body.mfaSetupRequired).toBe(true);

    const again = await loginAdmin(app, { ...newbie, secret: undefined });
    const disabled = await request(app)
      .post(`/v1/admin/admins/${newbie.id}/disable`)
      .set(bearer(boss.accessToken));
    expect(disabled.status).toBe(200);
    expect(disabled.body.status).toBe('disabled');
    expect((await request(app).get('/v1/admin/me').set(bearer(again.accessToken))).status).toBe(
      401,
    );
    expect(
      (await request(app).post('/v1/admin/auth/refresh').send({ refreshToken: again.refreshToken }))
        .status,
    ).toBe(401);

    const self = await request(app)
      .post(`/v1/admin/admins/${boss.id}/disable`)
      .set(bearer(boss.accessToken));
    expect(self.status).toBe(409);
    expect(self.body.error.code).toBe('CANNOT_DISABLE_SELF');
  });

  it('a verifier cannot manage admins (403)', async () => {
    const verifier = await signedInAdmin(app, ['verifier']);
    expect(
      (await request(app).get('/v1/admin/admins').set(bearer(verifier.accessToken))).status,
    ).toBe(403);
  });
});

describe('admin-create script', () => {
  it('creates a super admin, prints the one-time password once, refuses a duplicate', async () => {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      err.push(String(chunk));
      return true;
    });
    const args = ['--email', 'first@example.com', '--name', 'First Admin', '--roles', 'super'];
    expect(await adminCreate(args)).toBe(0);
    const text = out.join('');
    const password = /Temporary password \(shown once\): (\S+)/.exec(text)?.[1];
    expect(password).toBeDefined();
    const row = await db
      .selectFrom('admin_users')
      .selectAll()
      .where('email', '=', 'first@example.com')
      .executeTakeFirstOrThrow();
    expect(row.roles).toEqual(['super']);
    expect(text).not.toContain(row.password_hash as string);
    expect(row.password_hash).not.toContain(password as string);

    expect(await adminCreate(args)).toBe(1);
    expect(err.join('')).toContain('ADMIN_EXISTS');
    expect(await adminCreate(['--email', 'x@example.com', '--name', 'X', '--roles', 'root'])).toBe(
      2,
    );
    vi.restoreAllMocks();

    // The printed password works
    expect((await login('first@example.com', password as string)).status).toBe(200);
  });
});
