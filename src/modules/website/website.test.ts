import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { bearer, signUpWithGoogle } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { renderMarkdown } from '../../lib/markdown.js';

const app = createApp();

beforeEach(async () => {
  await resetState();
});

const form = (over: Record<string, unknown> = {}) => ({
  senderType: 'client',
  name: 'Ravi Kumar',
  phone: '98765 43210',
  email: 'ravi@example.com',
  city: 'Pune',
  message: 'I need help with a property matter.',
  consent: true,
  ...over,
});

const send = (b: object, origin = 'https://site.test') =>
  request(app).post('/v1/public/contact').set('Origin', origin).send(b);

describe('POST /v1/public/contact', () => {
  it('saves the message and returns only {ok:true}', async () => {
    const res = await send(form());
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ ok: true });
    expect(res.headers['access-control-allow-origin']).toBe('https://site.test');
    const rows = await db.selectFrom('contact_submissions').selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.phone).toBe('+919876543210');
    expect(rows[0]!.sender_type).toBe('client');
    expect(rows[0]!.status).toBe('new');
    expect(rows[0]!.ip_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('email and city are optional', async () => {
    const res = await send(form({ email: '', city: undefined }));
    expect(res.status).toBe(201);
  });

  it('validation: phone required, consent must be true, bad type', async () => {
    const res = await send(form({ phone: undefined, consent: false, senderType: 'x' }));
    expect(res.status).toBe(400);
    const paths = res.body.error.details.fields.map((f: { path: string }) => f.path);
    expect(paths).toEqual(expect.arrayContaining(['phone', 'consent', 'senderType']));
  });

  it('honeypot: success but not saved', async () => {
    const res = await send(form({ website: 'http://spam' }));
    expect(res.status).toBe(201);
    expect(await db.selectFrom('contact_submissions').select('id').execute()).toHaveLength(0);
  });

  it('foreign origin is refused', async () => {
    const res = await send(form(), 'https://evil.test');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ORIGIN_NOT_ALLOWED');
  });

  it('rate limit: 6th message in an hour is 429', async () => {
    for (let i = 0; i < 5; i++) expect((await send(form())).status).toBe(201);
    expect((await send(form())).status).toBe(429);
  });
});

describe('admin contact submissions', () => {
  it('401 without login, 403 for verifier, 403 for app users', async () => {
    expect((await request(app).get('/v1/admin/contact-submissions')).status).toBe(401);
    const v = await signedInAdmin(app, ['verifier']);
    expect(
      (await request(app).get('/v1/admin/contact-submissions').set(bearer(v.accessToken))).status,
    ).toBe(403);
    const u = await signUpWithGoogle(app, { role: 'client' });
    expect(
      (await request(app).get('/v1/admin/contact-submissions').set(bearer(u.accessToken))).status,
    ).toBe(401);
  });

  it('moderator lists, reads and updates', async () => {
    await send(form());
    const m = await signedInAdmin(app, ['moderator']);
    const list = await request(app)
      .get('/v1/admin/contact-submissions?status=new&q=ravi')
      .set(bearer(m.accessToken));
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);
    const id = list.body.items[0].id;
    const one = await request(app)
      .get(`/v1/admin/contact-submissions/${id}`)
      .set(bearer(m.accessToken));
    expect(one.body.message).toContain('property');
    const upd = await request(app)
      .patch(`/v1/admin/contact-submissions/${id}`)
      .set(bearer(m.accessToken))
      .send({ status: 'replied', internalNote: 'Called back' });
    expect(upd.status).toBe(200);
    expect(upd.body.status).toBe('replied');
    expect(upd.body.handledBy).not.toBeNull();
    const missing = await request(app)
      .get('/v1/admin/contact-submissions/00000000-0000-4000-8000-000000000000')
      .set(bearer(m.accessToken));
    expect(missing.status).toBe(404);
  });
});

describe('legal pages', () => {
  it('draft → publish → public; moderator cannot publish', async () => {
    const m = await signedInAdmin(app, ['moderator']);
    const s = await signedInAdmin(app, ['super'], 'Super');
    const created = await request(app)
      .post('/v1/admin/legal-pages')
      .set(bearer(m.accessToken))
      .send({ slug: 'terms', title: 'Terms of Service' });
    expect(created.status).toBe(201);
    expect((await request(app).get('/v1/public/legal/terms')).status).toBe(404);

    const saved = await request(app)
      .put('/v1/admin/legal-pages/terms')
      .set(bearer(m.accessToken))
      .send({ title: 'Terms of Service', content: '# Terms\n\nBe **nice**.' });
    expect(saved.status).toBe(200);

    const denied = await request(app)
      .post('/v1/admin/legal-pages/terms/publish')
      .set(bearer(m.accessToken));
    expect(denied.status).toBe(403);

    const pub = await request(app)
      .post('/v1/admin/legal-pages/terms/publish')
      .set(bearer(s.accessToken));
    expect(pub.status).toBe(200);
    expect(pub.body.version).toBe(1);

    const pubRes = await request(app).get('/v1/public/legal/terms');
    expect(pubRes.status).toBe(200);
    expect(pubRes.body.contentHtml).toContain('<strong>nice</strong>');
    expect(pubRes.headers['cache-control']).toContain('max-age=300');
    const list = await request(app).get('/v1/public/legal');
    expect(list.body.items.map((i: { slug: string }) => i.slug)).toEqual(['terms']);

    const del = await request(app).delete('/v1/admin/legal-pages/terms').set(bearer(m.accessToken));
    expect(del.status).toBe(409);
  });

  it('never-published draft can be deleted; duplicate slug is 409', async () => {
    const m = await signedInAdmin(app, ['moderator']);
    const mk = () =>
      request(app)
        .post('/v1/admin/legal-pages')
        .set(bearer(m.accessToken))
        .send({ slug: 'about', title: 'About Us' });
    expect((await mk()).status).toBe(201);
    expect((await mk()).status).toBe(409);
    expect(
      (await request(app).delete('/v1/admin/legal-pages/about').set(bearer(m.accessToken))).status,
    ).toBe(204);
  });
});

describe('markdown', () => {
  it('escapes HTML and drops unsafe links', () => {
    const html = renderMarkdown('<script>x</script> [a](javascript:alert(1)) [b](https://x.test)');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('href="https://x.test"');
  });
});
