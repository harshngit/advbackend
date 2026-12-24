import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { bearer } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { call, person, type Person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';

const app = createApp();
const sent: { title: string; body: string | null }[] = [];
beforeAll(() =>
  setPushProviderForTests({
    name: 'log',
    send: async (m: { title: string; body: string | null }) => {
      sent.push({ title: m.title, body: m.body });
      return { ok: true, messageId: 'x' };
    },
  } as never),
);
afterAll(() => setPushProviderForTests(null));

type Admin = Awaited<ReturnType<typeof signedInAdmin>>;
let mod: Admin;
let c: Person;
let a: Person;
beforeEach(async () => {
  await resetState();
  sent.length = 0;
  mod = await signedInAdmin(app, ['moderator'], 'Mod');
  c = await person(app, 'client');
  a = await person(app, 'advocate');
});

const adm = (who: Admin) => ({
  get: (p: string) => request(app).get(p).set(bearer(who.accessToken)),
  post: (p: string, b: object = {}) => request(app).post(p).set(bearer(who.accessToken)).send(b),
  patch: (p: string, b: object) => request(app).patch(p).set(bearer(who.accessToken)).send(b),
  del: (p: string) => request(app).delete(p).set(bearer(who.accessToken)),
});
const draft = (over: object = {}) => ({
  title: 'Supreme Court on bail in economic offences',
  category: 'judgment',
  excerpt: 'A short summary in our own words.',
  bodyMd: '## What changed\n\nThe court said **bail is the rule**. [Read](https://example.com/x)',
  court: 'Supreme Court of India',
  ...over,
});
async function published(over: object = {}, notify = false) {
  const d = await adm(mod).post('/v1/admin/updates', draft(over));
  expect(d.status).toBe(201);
  const p = await adm(mod).post(`/v1/admin/updates/${d.body.id}/publish`, {
    originalContent: true,
    notify,
  });
  expect(p.status).toBe(200);
  return d.body.id as string;
}

describe('legal updates (Module 20a)', () => {
  it('draft → publish → visible to clients and advocates, home list, detail', async () => {
    const d = await adm(mod).post('/v1/admin/updates', draft());
    expect(d.status).toBe(201);
    expect(d.body).toMatchObject({ status: 'draft', version: 1 });
    // a draft is not visible
    expect((await call(app, c.token).get(`/v1/updates/${d.body.id}`)).status).toBe(404);
    expect((await call(app, c.token).get('/v1/updates')).body.items).toHaveLength(0);
    const p = await adm(mod).post(`/v1/admin/updates/${d.body.id}/publish`, {
      originalContent: true,
      notify: false,
    });
    expect(p.status).toBe(200);
    expect(p.body.status).toBe('published');
    for (const who of [c, a]) {
      const list = await call(app, who.token).get('/v1/updates');
      expect(list.status).toBe(200);
      expect(list.body.items).toHaveLength(1);
      expect(list.body).toHaveProperty('nextCursor');
      const home = await call(app, who.token).get('/v1/updates/home');
      expect(home.body.items.map((i: { id: string }) => i.id)).toEqual([d.body.id]);
      const one = await call(app, who.token).get(`/v1/updates/${d.body.id}`);
      expect(one.status).toBe(200);
      expect(one.body).toMatchObject({ title: draft().title, bookmarked: false });
    }
    // publishing twice → 409; originalContent is required
    expect(
      (
        await adm(mod).post(`/v1/admin/updates/${d.body.id}/publish`, {
          originalContent: true,
        })
      ).status,
    ).toBe(409);
    const d2 = await adm(mod).post('/v1/admin/updates', draft());
    const bad = await adm(mod).post(`/v1/admin/updates/${d2.body.id}/publish`, {});
    expect(bad.status).toBe(400);
  });

  it('edit makes a new version, keeps a revision, audits; stale version → 409', async () => {
    const id = await published();
    const e = await adm(mod).patch(`/v1/admin/updates/${id}`, { version: 1, title: 'New title' });
    expect(e.status).toBe(200);
    expect(e.body).toMatchObject({ version: 2, title: 'New title' });
    const stale = await adm(mod).patch(`/v1/admin/updates/${id}`, { version: 1, title: 'X y' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    const revs = await adm(mod).get(`/v1/admin/updates/${id}/revisions`);
    expect(revs.body.items).toHaveLength(1);
    expect(revs.body.items[0].version).toBe(1);
    const audits = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('target_id', '=', id)
      .execute();
    const actions = audits.map((r) => r.action);
    expect(actions).toEqual(
      expect.arrayContaining(['legal_update.create', 'legal_update.publish', 'legal_update.edit']),
    );
    expect((await call(app, c.token).get(`/v1/updates/${id}`)).body.title).toBe('New title');
  });

  it('archive hides it; delete: published → 409, archived → 204', async () => {
    const id = await published();
    expect((await adm(mod).del(`/v1/admin/updates/${id}`)).status).toBe(409);
    expect((await adm(mod).post(`/v1/admin/updates/${id}/archive`)).status).toBe(200);
    expect((await call(app, c.token).get(`/v1/updates/${id}`)).status).toBe(404);
    expect((await adm(mod).del(`/v1/admin/updates/${id}`)).status).toBe(204);
    expect((await adm(mod).get(`/v1/admin/updates/${id}`)).status).toBe(404);
  });

  it('validation: HTML, non-https links, unknown fields', async () => {
    for (const over of [
      { bodyMd: 'Hello <script>alert(1)</script> world' },
      { bodyMd: 'See [this](http://example.com) now' },
      { sourceUrl: 'http://example.com' },
      { extra: 1 },
    ]) {
      const r = await adm(mod).post('/v1/admin/updates', draft(over));
      expect(r.status).toBe(400);
      expect(r.body.error.details.fields.length).toBeGreaterThan(0);
    }
  });

  it('search and category filter', async () => {
    await published({ title: 'Tenancy rules changed', category: 'notification', court: null });
    await published();
    const q = await call(app, a.token).get('/v1/updates?q=tenancy');
    expect(q.body.items.map((i: { title: string }) => i.title)).toEqual(['Tenancy rules changed']);
    const cat = await call(app, a.token).get('/v1/updates?category=judgment');
    expect(cat.body.items).toHaveLength(1);
    expect((await call(app, a.token).get('/v1/updates?q=x')).status).toBe(400);
  });

  it('bookmarks: add (201, then 200), list, remove; hidden updates drop out', async () => {
    const id = await published();
    const b = { targetType: 'legal_update', targetId: id };
    expect((await call(app, c.token).post('/v1/bookmarks', b)).status).toBe(201);
    expect((await call(app, c.token).post('/v1/bookmarks', b)).status).toBe(200);
    expect((await call(app, c.token).get(`/v1/updates/${id}`)).body.bookmarked).toBe(true);
    const list = await call(app, c.token).get('/v1/bookmarks');
    expect(list.body.items).toHaveLength(1);
    // another user's bookmarks are their own
    expect((await call(app, a.token).get('/v1/bookmarks')).body.items).toHaveLength(0);
    // a draft cannot be saved
    const d = await adm(mod).post('/v1/admin/updates', draft());
    const nb = await call(app, c.token).post('/v1/bookmarks', {
      targetType: 'legal_update',
      targetId: d.body.id,
    });
    expect(nb.status).toBe(404);
    await adm(mod).post(`/v1/admin/updates/${id}/archive`);
    expect((await call(app, c.token).get('/v1/bookmarks')).body.items).toHaveLength(0);
    await adm(mod).post(`/v1/admin/updates/${id}/publish`, {
      originalContent: true,
      notify: false,
    });
    const del = await request(app).delete('/v1/bookmarks').set(bearer(c.token)).send(b);
    expect(del.status).toBe(204);
    expect((await call(app, c.token).get('/v1/bookmarks')).body.items).toHaveLength(0);
  });

  it('permissions: 401 without sign-in, a verifier writes own blogs (20d), app user 401/403', async () => {
    expect((await request(app).get('/v1/updates')).status).toBe(401);
    expect((await request(app).get('/v1/bookmarks')).status).toBe(401);
    const ver = await signedInAdmin(app, ['verifier'], 'Ver');
    expect((await adm(ver).get('/v1/admin/updates')).status).toBe(200);
    expect((await adm(ver).post('/v1/admin/updates', draft())).status).toBe(201);
    const r = await call(app, a.token).get('/v1/admin/updates');
    expect([401, 403]).toContain(r.status);
    const sup = await signedInAdmin(app, ['super'], 'Sup');
    expect((await adm(sup).get('/v1/admin/updates')).status).toBe(200);
  });

  it('push: off by default; on → one push; a second publish the same day → none', async () => {
    const prefs = await call(app, a.token).get('/v1/notifications/prefs');
    const item = prefs.body.items.find((i: { type: string }) => i.type === 'updates.new');
    expect(item).toMatchObject({ push: false });
    await published({}, true);
    expect(sent).toHaveLength(0);
    const on = await call(app, a.token).put('/v1/notifications/prefs', {
      items: [{ type: 'updates.new', push: true }],
    });
    expect(on.status).toBe(200);
    await published({ title: 'Second one today' }, true);
    expect(sent).toEqual([{ title: 'New legal update', body: 'Open Advo360 to read it.' }]);
    await published({ title: 'Third one today' }, true);
    expect(sent).toHaveLength(1);
    // notify false → no push at all
    expect(
      await db
        .selectFrom('notifications')
        .select('id')
        .where('user_id', '=', c.id)
        .where('type', '=', 'updates.new')
        .execute(),
    ).toHaveLength(0);
  });
});
