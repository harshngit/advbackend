import { createHash } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { bearer } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { call, person, type Person } from '../../../tests/helpers/people.js';
import { getBytes, putBytes } from '../../../tests/helpers/storage.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';

/** Module 20d: admins' blogs (editorial) with a cover image; imported news is read-only. */
const app = createApp();
type Admin = Awaited<ReturnType<typeof signedInAdmin>>;
let ver: Admin;
let mod: Admin;
let sup: Admin;
let c: Person;
let a: Person;
beforeEach(async () => {
  await resetState();
  ver = await signedInAdmin(app, ['verifier'], 'Vera Writer');
  mod = await signedInAdmin(app, ['moderator'], 'Mo Moderator');
  sup = await signedInAdmin(app, ['super'], 'Sue Super');
  c = await person(app, 'client');
  a = await person(app, 'advocate');
});

const adm = (who: Admin) => ({
  get: (p: string) => request(app).get(p).set(bearer(who.accessToken)),
  post: (p: string, b: object = {}) => request(app).post(p).set(bearer(who.accessToken)).send(b),
  patch: (p: string, b: object) => request(app).patch(p).set(bearer(who.accessToken)).send(b),
  del: (p: string) => request(app).delete(p).set(bearer(who.accessToken)),
});
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(200, 7)]);
const PDF = Buffer.from('%PDF-1.4\n% test\n');

async function upload(who: Admin, purpose: string, mime: string, bytes: Buffer) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const t = await adm(who).post('/v1/admin/files/uploads', {
    purpose,
    mime,
    sizeBytes: bytes.length,
    sha256,
  });
  expect(t.status).toBe(201);
  expect((await putBytes(app, t.body.uploadUrl, t.body.headers, bytes)).status).toBe(200);
  expect((await adm(who).post(`/v1/admin/files/${t.body.fileId}/complete`)).status).toBe(200);
  return t.body.fileId as string;
}
const blog = (over: object = {}) => ({
  title: 'Five things I learnt in my first year at the Bar',
  category: 'other',
  excerpt: 'Notes from a year of hearings.',
  bodyMd: '## One\n\nPrepare the brief **twice**. [More](https://example.com/notes)',
  ...over,
});
async function publish(who: Admin, id: string) {
  const p = await adm(who).post(`/v1/admin/updates/${id}/publish`, {
    originalContent: true,
    notify: false,
  });
  expect(p.status).toBe(200);
}
async function newsItem() {
  const r = await db
    .insertInto('legal_updates')
    .values({
      title: 'Imported headline',
      category: 'other',
      source: 'Some Paper',
      excerpt: 'Short description from the publisher.',
      body_md: null,
      source_type: 'news',
      provider: 'newsdata',
      source_url: 'https://news.example.com/a',
      url_normalised: 'news.example.com/a',
      status: 'published',
      published_at: new Date(),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return r.id;
}
const fileGone = async (id: string) =>
  (await db.selectFrom('files').select('deleted_at').where('id', '=', id).executeTakeFirstOrThrow())
    .deleted_at !== null;

describe('admin blogs (Module 20d)', () => {
  it('any admin writes a blog with cover + PDF + link → the Blogs tab shows author and cover', async () => {
    const cover = await upload(ver, 'blog_cover', 'image/png', PNG);
    const pdf = await upload(ver, 'legal_update', 'application/pdf', PDF);
    const d = await adm(ver).post(
      '/v1/admin/updates',
      blog({ coverFileId: cover, fileId: pdf, sourceUrl: 'https://example.com/full' }),
    );
    expect(d.status).toBe(201);
    expect(d.body).toMatchObject({
      sourceType: 'editorial',
      status: 'draft',
      author: { name: 'Vera Writer' },
      coverImage: { fileId: cover, mime: 'image/png' },
    });
    // Draft: not in the app, its cover not readable.
    expect((await call(app, c.token).get(`/v1/updates/${d.body.id}`)).status).toBe(404);
    expect((await call(app, c.token).get(`/v1/files/${cover}/url`)).status).toBe(404);

    await publish(ver, d.body.id);
    const news = await newsItem();
    for (const who of [c, a]) {
      const tab = await call(app, who.token).get('/v1/updates?sourceType=editorial');
      expect(tab.status).toBe(200);
      expect(tab.body.items.map((x: { id: string }) => x.id)).toEqual([d.body.id]);
      const card = tab.body.items[0];
      expect(card.author.name).toBe('Vera Writer');
      expect(card.coverImage.fileId).toBe(cover);
      expect(card.imageUrl).toBe(card.coverImage.url);
      const img = await getBytes(app, card.coverImage.url);
      expect(img.status).toBe(200);
      expect(img.body.equals(PNG)).toBe(true);
    }
    const newsTab = await call(app, c.token).get('/v1/updates?sourceType=news');
    expect(newsTab.body.items.map((x: { id: string }) => x.id)).toEqual([news]);
    expect(newsTab.body.items[0]).toMatchObject({ author: null, coverImage: null });
    const all = await call(app, c.token).get('/v1/updates');
    expect(all.body.items).toHaveLength(2);
    const detail = await call(app, a.token).get(`/v1/updates/${d.body.id}`);
    expect(detail.body).toMatchObject({
      bodyMd: expect.stringContaining('Prepare the brief'),
      sourceUrl: 'https://example.com/full',
      file: { id: pdf },
      author: { name: 'Vera Writer' },
    });
    expect((await call(app, c.token).get(`/v1/files/${cover}/url`)).status).toBe(200);
    expect((await call(app, c.token).get('/v1/updates?sourceType=blog')).status).toBe(400);
  });

  it('each admin sees and changes only their own blogs (else 404); super: all', async () => {
    const d = await adm(ver).post('/v1/admin/updates', blog());
    const id = d.body.id as string;
    const mine = await adm(mod).post('/v1/admin/updates', blog({ title: 'Moderator blog' }));
    const list = await adm(mod).get('/v1/admin/updates?sourceType=editorial');
    expect(list.body.items.map((x: { id: string }) => x.id)).toEqual([mine.body.id]);
    for (const res of [
      await adm(mod).get(`/v1/admin/updates/${id}`),
      await adm(mod).patch(`/v1/admin/updates/${id}`, { version: 1, title: 'Taken over' }),
      await adm(mod).post(`/v1/admin/updates/${id}/publish`, { originalContent: true }),
      await adm(mod).post(`/v1/admin/updates/${id}/archive`),
      await adm(mod).get(`/v1/admin/updates/${id}/revisions`),
      await adm(mod).del(`/v1/admin/updates/${id}`),
    ]) {
      expect(res.status).toBe(404);
    }
    const supList = await adm(sup).get('/v1/admin/updates?sourceType=editorial');
    expect(supList.body.items).toHaveLength(2);
    const e = await adm(sup).patch(`/v1/admin/updates/${id}`, {
      version: 1,
      title: 'Fixed by super',
    });
    expect(e.status).toBe(200);
    expect(e.body).toMatchObject({
      title: 'Fixed by super',
      version: 2,
      author: { name: 'Vera Writer' },
    });
    const own = await adm(ver).patch(`/v1/admin/updates/${id}`, {
      version: 2,
      excerpt: 'Mine again.',
    });
    expect(own.status).toBe(200);
    expect((await adm(ver).del(`/v1/admin/updates/${id}`)).status).toBe(204);
  });

  it('cover: replace / remove / delete release the old file; wrong kinds refused', async () => {
    const pdf = await upload(ver, 'legal_update', 'application/pdf', PDF);
    const bad = await adm(ver).post('/v1/admin/updates', blog({ coverFileId: pdf }));
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe('FILE_NOT_READY');
    const first = await upload(ver, 'blog_cover', 'image/jpeg', PNG);
    const d = await adm(ver).post('/v1/admin/updates', blog({ coverFileId: first }));
    const second = await upload(ver, 'blog_cover', 'image/webp', PNG);
    const r1 = await adm(ver).patch(`/v1/admin/updates/${d.body.id}`, {
      version: 1,
      coverFileId: second,
    });
    expect(r1.body.coverImage.fileId).toBe(second);
    expect(await fileGone(first)).toBe(true);
    const r2 = await adm(ver).patch(`/v1/admin/updates/${d.body.id}`, {
      version: 2,
      coverFileId: null,
    });
    expect(r2.body).toMatchObject({ coverImage: null, imageUrl: null });
    expect(await fileGone(second)).toBe(true);
    const third = await upload(ver, 'blog_cover', 'image/png', PNG);
    await adm(ver).patch(`/v1/admin/updates/${d.body.id}`, { version: 3, coverFileId: third });
    expect((await adm(ver).del(`/v1/admin/updates/${d.body.id}`)).status).toBe(204);
    expect(await fileGone(third)).toBe(true);
  });

  it('upload validation: cover type and size, PDF type', async () => {
    const t = (b: object) =>
      adm(ver).post('/v1/admin/files/uploads', { sizeBytes: 100, sha256: 'a'.repeat(64), ...b });
    const pdfCover = await t({ purpose: 'blog_cover', mime: 'application/pdf' });
    expect(pdfCover.status).toBe(400);
    expect(pdfCover.body.error.details.fields[0].path).toBe('mime');
    const big = await t({
      purpose: 'blog_cover',
      mime: 'image/png',
      sizeBytes: 5 * 1024 * 1024 + 1,
    });
    expect(big.status).toBe(400);
    expect(big.body.error.details.fields[0].path).toBe('sizeBytes');
    const imgPdf = await t({ purpose: 'legal_update', mime: 'image/png' });
    expect(imgPdf.status).toBe(400);
    expect((await t({ purpose: 'avatar', mime: 'image/png' })).status).toBe(400);
    expect((await t({ purpose: 'blog_cover', mime: 'image/webp' })).status).toBe(201);
  });

  it('imported news is read-only: every edit → 422; archive / unpublish / delete still work', async () => {
    const id = await newsItem();
    for (const b of [
      { version: 1, title: 'Changed' },
      { version: 1, category: 'judgment' },
      { version: 1, court: 'Supreme Court of India' },
      { version: 1, coverFileId: null },
    ]) {
      const r = await adm(mod).patch(`/v1/admin/updates/${id}`, b);
      expect(r.status).toBe(422);
      expect(r.body.error.code).toBe('NEWS_FIELD_READ_ONLY');
    }
    expect(
      (await adm(sup).patch(`/v1/admin/updates/${id}`, { version: 1, category: 'judgment' }))
        .status,
    ).toBe(422);
    const row = await db
      .selectFrom('legal_updates')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ title: 'Imported headline', category: 'other', version: 1 });
    expect((await adm(mod).post(`/v1/admin/updates/${id}/archive`)).body.status).toBe('archived');
    expect((await adm(mod).del(`/v1/admin/updates/${id}`)).status).toBe(204);
  });

  it('news is moderator + super only: a verifier gets 403 and does not see it in the list', async () => {
    const id = await newsItem();
    expect((await adm(ver).get(`/v1/admin/updates/${id}`)).status).toBe(403);
    expect((await adm(ver).post(`/v1/admin/updates/${id}/archive`)).status).toBe(403);
    expect((await adm(ver).post(`/v1/admin/updates/${id}/approve`)).status).toBe(403);
    expect((await adm(ver).get('/v1/admin/updates')).body.items).toEqual([]);
    expect(
      (await adm(mod).get('/v1/admin/updates')).body.items.map((x: { id: string }) => x.id),
    ).toEqual([id]);
  });

  it('401 not signed in; an app user on admin routes 401/403; validation 400', async () => {
    expect((await request(app).get('/v1/admin/updates')).status).toBe(401);
    expect((await request(app).post('/v1/admin/updates').send(blog())).status).toBe(401);
    expect((await request(app).get('/v1/updates?sourceType=editorial')).status).toBe(401);
    expect([401, 403]).toContain(
      (await call(app, a.token).post('/v1/admin/updates', blog())).status,
    );
    const v = await adm(ver).post('/v1/admin/updates', blog({ coverFileId: 'nope' }));
    expect(v.status).toBe(400);
    expect(v.body.error.details.fields[0].path).toBe('coverFileId');
  });
});
