import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestAdmin, loginAdmin, signedInAdmin } from '../../../tests/helpers/admin.js';
import { bearer, signUpWithGoogle } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { adminIpAllowed, adminIpConfig } from '../../middleware/adminAuth.js';
import { main as adminCreate } from '../../scripts/admin-create.js';
import { main as adminResetPassword } from '../../scripts/admin-reset-password.js';

const app = createApp();

beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
});

const login = (email: string, password: string) =>
  request(app).post('/v1/admin/auth/login').send({ email, password });
const adminRow = (id: string) =>
  db.selectFrom('admin_users').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const auditActions = async () =>
  (await db.selectFrom('audit_logs').select('action').orderBy('created_at').execute()).map(
    (r) => r.action,
  );

describe('admin sign-in: email + password → tokens (two-step verification off)', () => {
  it('signs in straight away; audited; no MFA step', async () => {
    const admin = await createTestAdmin(['verifier']);
    const ok = await login(admin.email, admin.password);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      accessToken: expect.any(String),
      refreshToken: expect.stringMatching(/^art_/),
      expiresIn: 900,
      admin: { id: admin.id, email: admin.email, roles: ['verifier'], mfaEnabled: false },
    });
    expect(ok.body.mfaToken).toBeUndefined();
    expect((await adminRow(admin.id)).last_login_at).not.toBeNull();

    const me = await request(app).get('/v1/admin/me').set(bearer(ok.body.accessToken));
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ id: admin.id, roles: ['verifier'] });
    expect(JSON.stringify(me.body)).not.toMatch(/password|mfa_secret|secret/i);

    // The MFA routes are switched off
    expect((await request(app).post('/v1/admin/auth/mfa/setup').send({})).status).toBe(404);
    expect((await request(app).post('/v1/admin/auth/mfa/verify').send({})).status).toBe(404);
    expect(await auditActions()).toEqual(expect.arrayContaining(['admin.create', 'admin.login']));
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

  it('validation: bad email → 400 with fields', async () => {
    const res = await login('not-an-email', 'x');
    expect(res.status).toBe(400);
    expect(res.body.error.details.fields[0].path).toBe('email');
  });

  it('5 wrong passwords lock the account for 15 minutes (even the right one is refused)', async () => {
    const admin = await createTestAdmin();
    for (let i = 0; i < 5; i++) {
      expect((await login(admin.email, 'wrong-password-1')).status).toBe(401);
    }
    const locked = await login(admin.email, admin.password);
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('RATE_LIMITED');
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(800);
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
  it('super creates, lists and disables admins (sessions end at once)', async () => {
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

    const again = await loginAdmin(app, newbie);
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

describe('admin-reset-password script', () => {
  function capture() {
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
    return { out, err };
  }

  it('sets a new one-time password, ends sessions, clears a lock, audits; old password fails', async () => {
    const admin = await signedInAdmin(app, ['super']);
    await db
      .updateTable('admin_users')
      .set({ failed_logins: 3, locked_until: new Date(Date.now() + 60_000) })
      .where('id', '=', admin.id)
      .execute();
    const { out } = capture();
    expect(await adminResetPassword(['--email', admin.email.toUpperCase()])).toBe(0);
    vi.restoreAllMocks();
    const text = out.join('');
    const password = /Temporary password \(shown once\): (\S+)/.exec(text)?.[1] as string;
    expect(password).toBeDefined();
    expect(password).not.toBe(admin.password);
    const row = await adminRow(admin.id);
    expect(text).not.toContain(row.password_hash as string);
    expect(row.locked_until).toBeNull();
    expect(row.failed_logins).toBe(0);

    // Every session ended at once
    expect((await request(app).get('/v1/admin/me').set(bearer(admin.accessToken))).status).toBe(
      401,
    );
    expect(
      (await request(app).post('/v1/admin/auth/refresh').send({ refreshToken: admin.refreshToken }))
        .status,
    ).toBe(401);
    expect((await login(admin.email, admin.password)).status).toBe(401);
    expect((await login(admin.email, password)).status).toBe(200);

    const audit = await db
      .selectFrom('audit_logs')
      .selectAll()
      .where('action', '=', 'admin.password_reset')
      .executeTakeFirstOrThrow();
    expect(audit).toMatchObject({ actor_type: 'system', actor_id: null, target_id: admin.id });
  });

  it('unknown email → exit 1 (NOT_FOUND); bad / missing email → exit 2; nothing changes', async () => {
    const admin = await createTestAdmin();
    const { err } = capture();
    expect(await adminResetPassword(['--email', 'nobody@example.com'])).toBe(1);
    expect(await adminResetPassword(['--email', 'not-an-email'])).toBe(2);
    expect(await adminResetPassword([])).toBe(2);
    vi.restoreAllMocks();
    expect(err.join('')).toContain('NOT_FOUND');
    expect((await login(admin.email, admin.password)).status).toBe(200);
    expect(await auditActions()).not.toContain('admin.password_reset');
  });
});

describe('PATCH /v1/admin/admins/:id (roles, super only)', () => {
  const patch = (token: string, id: string, body: unknown) =>
    request(app)
      .patch(`/v1/admin/admins/${id}`)
      .set(bearer(token))
      .send(body as object);

  it('super changes roles; they apply at once on the same token; audited', async () => {
    const boss = await signedInAdmin(app, ['super'], 'Boss');
    const mod = await signedInAdmin(app, ['moderator'], 'Mod');
    expect(
      (await request(app).get('/v1/admin/verifications').set(bearer(mod.accessToken))).status,
    ).toBe(403);

    const res = await patch(boss.accessToken, mod.id, { roles: ['verifier'] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: mod.id, roles: ['verifier'], status: 'active' });
    expect(
      (await request(app).get('/v1/admin/verifications').set(bearer(mod.accessToken))).status,
    ).toBe(200);
    expect((await request(app).get('/v1/admin/courts').set(bearer(mod.accessToken))).status).toBe(
      403,
    );

    const multi = await patch(boss.accessToken, mod.id, { roles: ['verifier', 'moderator'] });
    expect(multi.body.roles.sort()).toEqual(['moderator', 'verifier']);
    expect((await request(app).get('/v1/admin/courts').set(bearer(mod.accessToken))).status).toBe(
      200,
    );
    // Same roles again → no change, no audit row.
    expect(
      (await patch(boss.accessToken, mod.id, { roles: ['moderator', 'verifier'] })).status,
    ).toBe(200);

    const rows = await db
      .selectFrom('audit_logs')
      .select(['actor_id', 'target_id', 'meta'])
      .where('action', '=', 'admin.roles_change')
      .orderBy('created_at')
      .execute();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      actor_id: boss.id,
      target_id: mod.id,
      meta: { before: ['moderator'], after: ['verifier'] },
    });
  });

  it('at least one active super must remain (role change and disable)', async () => {
    const boss = await signedInAdmin(app, ['super'], 'Boss');
    const self = await patch(boss.accessToken, boss.id, { roles: ['verifier'] });
    expect(self.status).toBe(409);
    expect(self.body.error.code).toBe('LAST_SUPER_ADMIN');
    expect((await adminRow(boss.id)).roles).toEqual(['super']);

    // Another super exists → demoting yourself is allowed (keeping a second role works too).
    const other = await signedInAdmin(app, ['super'], 'Other');
    const promoted = await patch(boss.accessToken, boss.id, { roles: ['super', 'verifier'] });
    expect(promoted.status).toBe(200);
    const down = await patch(other.accessToken, other.id, { roles: ['moderator'] });
    expect(down.status).toBe(200);
    // Now boss is the only super: other (no longer super) can't act; boss can't demote itself.
    expect((await patch(other.accessToken, boss.id, { roles: ['verifier'] })).status).toBe(403);
    expect((await patch(boss.accessToken, boss.id, { roles: ['verifier'] })).body.error.code).toBe(
      'LAST_SUPER_ADMIN',
    );

    // A disabled super doesn't count.
    const third = await signedInAdmin(app, ['super'], 'Third');
    expect(
      (
        await request(app)
          .post(`/v1/admin/admins/${third.id}/disable`)
          .set(bearer(boss.accessToken))
      ).status,
    ).toBe(200);
    expect((await patch(boss.accessToken, boss.id, { roles: ['verifier'] })).status).toBe(409);
    // A disabled admin's roles can still be edited.
    expect((await patch(boss.accessToken, third.id, { roles: ['verifier'] })).status).toBe(200);
  });

  it('validation → 400; unknown admin → 404; not super → 403; no token → 401', async () => {
    const boss = await signedInAdmin(app, ['super']);
    const target = await createTestAdmin(['moderator']);
    for (const [body, path] of [
      [{ roles: [] }, 'roles'],
      [{ roles: ['owner'] }, 'roles.0'],
      [{ roles: ['verifier', 'verifier'] }, 'roles'],
      [{}, 'roles'],
    ] as const) {
      const r = await patch(boss.accessToken, target.id, body);
      expect(r.status).toBe(400);
      expect(r.body.error.details.fields[0].path).toBe(path);
    }
    expect(
      (await patch(boss.accessToken, target.id, { roles: ['verifier'], name: 'x' })).status,
    ).toBe(400);
    const missing = await patch(boss.accessToken, '00000000-0000-7000-8000-000000000000', {
      roles: ['verifier'],
    });
    expect(missing.status).toBe(404);
    for (const roles of [['verifier'], ['moderator']] as const) {
      const admin = await signedInAdmin(app, [...roles]);
      expect((await patch(admin.accessToken, target.id, { roles: ['super'] })).status).toBe(403);
    }
    expect(
      (
        await request(app)
          .patch(`/v1/admin/admins/${target.id}`)
          .send({ roles: ['super'] })
      ).status,
    ).toBe(401);
    expect((await adminRow(target.id)).roles).toEqual(['moderator']);
  });
});

describe('admin forgot / reset password (temporary, token in the response)', () => {
  const forgot = (email: string) =>
    request(app).post('/v1/admin/auth/password/forgot').send({ identifier: email });
  const reset = (resetToken: string, newPassword: string) =>
    request(app).post('/v1/admin/auth/password/reset').send({ resetToken, newPassword });

  it('forgot → token; reset → new password works, old fails, sessions end; token works once; audited', async () => {
    const boss = await signedInAdmin(app, ['super'], 'Boss');
    const f = await forgot(boss.email.toUpperCase());
    expect(f.status).toBe(200);
    expect(f.body).toMatchObject({ accountFound: true, resetToken: expect.any(String) });
    expect(Date.parse(f.body.expiresAt)).toBeGreaterThan(Date.now());

    const weak = await reset(f.body.resetToken, 'short');
    expect(weak.status).toBe(400);
    expect(weak.body.error.details.fields[0].path).toBe('newPassword');

    const ok = await reset(f.body.resetToken, 'Brand-new-admin-pass-42');
    expect(ok.status).toBe(204);
    expect((await request(app).get('/v1/admin/me').set(bearer(boss.accessToken))).status).toBe(401);
    expect((await login(boss.email, boss.password)).status).toBe(401);
    expect((await login(boss.email, 'Brand-new-admin-pass-42')).status).toBe(200);

    const reused = await reset(f.body.resetToken, 'Another-admin-pass-42');
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('TOKEN_INVALID');
    expect(await auditActions()).toEqual(
      expect.arrayContaining(['admin.password_forgot', 'admin.password_reset']),
    );
  });

  it('only the newest token works; unknown / disabled admin → 404; bad input → 400', async () => {
    const admin = await createTestAdmin(['verifier']);
    const first = await forgot(admin.email);
    const second = await forgot(admin.email);
    expect((await reset(first.body.resetToken, 'First-token-pass-1234')).status).toBe(422);
    expect((await reset(second.body.resetToken, 'Second-token-pass-1234')).status).toBe(204);

    const none = await forgot('nobody@example.com');
    expect(none.status).toBe(404);
    expect(none.body.error.code).toBe('ACCOUNT_NOT_FOUND');
    await db
      .updateTable('admin_users')
      .set({ status: 'disabled' })
      .where('id', '=', admin.id)
      .execute();
    expect((await forgot(admin.email)).status).toBe(404);

    const bad = await forgot('');
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.fields[0].path).toBe('identifier');
    expect((await reset('x'.repeat(30), 'Whatever-pass-12345')).status).toBe(422);
  });
});
