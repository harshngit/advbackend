import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, setAdvocateStatus, signUpWithGoogle } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { generateIdNumber, generateQrToken, qrUrlFor } from './digital-id.config.js';
import { escapeHtml } from './digital-id.page.js';

const app = createApp();

beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
});

let seq = 4000;
/** A verified advocate with a Digital ID, made directly in the database. */
async function advocateWithId(rollName: string, status = 'verified') {
  const auth = await signUpWithGoogle(app, { role: 'advocate' });
  await db
    .updateTable('advocate_profiles')
    .set({
      roll_name: rollName,
      enrolment_no: `MAH/${++seq}/2012`,
      state_bar_council: 'Maharashtra & Goa',
      verified_at: new Date('2026-01-15T10:00:00Z'),
    })
    .where('user_id', '=', auth.user.id)
    .execute();
  await setAdvocateStatus(auth.user.id, status);
  const qrToken = generateQrToken();
  await db
    .insertInto('digital_ids')
    .values({ advocate_id: auth.user.id, id_number: generateIdNumber('MAH'), qr_token: qrToken })
    .execute();
  return { ...auth, qrToken };
}

describe('Digital ID config', () => {
  it('number ADV-<COUNCIL>-<YY>-<6>, no 0/O/1/I; QR token 22 chars; QR URL from PUBLIC_VERIFY_BASE_URL', () => {
    const n = generateIdNumber('MAH', new Date('2026-03-01T00:00:00Z'));
    expect(n).toMatch(/^ADV-MAH-26-[2-9A-HJ-NP-Z]{6}$/);
    expect(generateQrToken()).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(generateQrToken()).not.toBe(generateQrToken());
    expect(qrUrlFor('abc')).toBe('https://api.advsos360.com/v/abc');
  });
});

describe('GET /v1/advocates/me/digital-id', () => {
  it('401 without a token; client 403; unverified advocate 403 ADVOCATE_NOT_VERIFIED', async () => {
    expect((await request(app).get('/v1/advocates/me/digital-id')).status).toBe(401);
    const client = await signUpWithGoogle(app, { role: 'client' });
    const c = await request(app).get('/v1/advocates/me/digital-id').set(bearer(client.accessToken));
    expect(c.status).toBe(403);
    expect(c.body.error.code).toBe('FORBIDDEN');
    const adv = await signUpWithGoogle(app, { role: 'advocate' });
    const a = await request(app).get('/v1/advocates/me/digital-id').set(bearer(adv.accessToken));
    expect(a.body.error.code).toBe('ADVOCATE_NOT_VERIFIED');
  });

  it('verified without an ID → 404; with one → 200 (own ID only)', async () => {
    const adv = await signUpWithGoogle(app, { role: 'advocate' });
    await setAdvocateStatus(adv.user.id, 'verified');
    expect(
      (await request(app).get('/v1/advocates/me/digital-id').set(bearer(adv.accessToken))).status,
    ).toBe(404);
    const other = await advocateWithId('Other Person');
    const mine = await request(app)
      .get('/v1/advocates/me/digital-id')
      .set(bearer(other.accessToken));
    expect(mine.status).toBe(200);
    expect(mine.body.qrUrl).toBe(qrUrlFor(other.qrToken));
  });
});

describe('public verify', () => {
  it('unknown or malformed token → 404 (JSON and HTML)', async () => {
    const json = await request(app).get(`/v1/public/verify/${generateQrToken()}`);
    expect(json.status).toBe(404);
    expect(json.body.error.code).toBe('NOT_FOUND');
    expect((await request(app).get('/v1/public/verify/short')).status).toBe(404);
    const page = await request(app).get(`/v/${generateQrToken()}`);
    expect(page.status).toBe(404);
    expect(page.headers['content-type']).toMatch(/text\/html/);
    expect(page.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(page.text).toContain('ID not found');
  });

  it('escapes names in the HTML page', async () => {
    const evil = '<script>alert("x")</script> & \'Co\'';
    const { qrToken } = await advocateWithId(evil);
    const page = await request(app).get(`/v/${qrToken}`);
    expect(page.status).toBe(200);
    expect(page.text).not.toContain('<script>');
    expect(page.text).toContain(escapeHtml(evil));
    expect(page.text).toContain('15 January 2026');
    const json = await request(app).get(`/v1/public/verify/${qrToken}`);
    expect(json.body.name).toBe(evil);
    expect(json.body.photoUrl).toBeNull();
  });

  it('revoked ID → "revoked"; suspended advocate → "suspended"', async () => {
    const a = await advocateWithId('Revoked Person');
    await db
      .updateTable('digital_ids')
      .set({ revoked_at: new Date() })
      .where('qr_token', '=', a.qrToken)
      .execute();
    expect((await request(app).get(`/v1/public/verify/${a.qrToken}`)).body.status).toBe('revoked');
    const s = await advocateWithId('Suspended Person', 'suspended');
    expect((await request(app).get(`/v1/public/verify/${s.qrToken}`)).body.status).toBe(
      'suspended',
    );
    const page = await request(app).get(`/v/${a.qrToken}`);
    expect(page.text).toContain('Not valid');
  });

  it('60 / min / IP → 429 (JSON and HTML share the limit)', async () => {
    const token = generateQrToken();
    for (let i = 0; i < 59; i++) await request(app).get(`/v1/public/verify/${token}`);
    expect((await request(app).get(`/v/${token}`)).status).toBe(404); // 60th
    const json = await request(app).get(`/v1/public/verify/${token}`);
    expect(json.status).toBe(429);
    expect(json.headers['retry-after']).toBeDefined();
    const page = await request(app).get(`/v/${token}`);
    expect(page.status).toBe(429);
    expect(page.text).toContain('Too many checks');
  });
});
