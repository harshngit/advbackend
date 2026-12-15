import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { signedInAdmin, type TestAdmin } from '../../../tests/helpers/admin.js';
import { bearer, signInWithGoogle, signUpWithGoogle } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { insertCourt, submittedEnrolment, uploadFile } from '../../../tests/helpers/enrolment.js';
import { getBytes } from '../../../tests/helpers/storage.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { DIGITAL_ID_NUMBER_PATTERN } from '../digital-id/digital-id.config.js';
import { runVerificationRetention } from '../enrolment/enrolment.retention.js';

const app = createApp();

beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
});

const A = '/v1/admin';
const rollCheck = () => ({
  rollCheck: {
    source: 'Bar Council of Maharashtra & Goa roll',
    matchedName: 'Asha Kulkarni',
    checkedAt: new Date().toISOString(),
  },
});
const as = (admin: TestAdmin) => bearer(admin.accessToken);
const post = (admin: TestAdmin, path: string, body: object = {}, key?: string) => {
  const req = request(app).post(`${A}${path}`).set(as(admin));
  if (key) req.set('Idempotency-Key', key);
  return req.send(body);
};
const get = (admin: TestAdmin, path: string) => request(app).get(`${A}${path}`).set(as(admin));
const actions = async () =>
  (
    await db.selectFrom('audit_logs').select('action').orderBy('created_at').orderBy('id').execute()
  ).map((r) => r.action);
const profileOf = (userId: string) =>
  db
    .selectFrom('advocate_profiles')
    .selectAll()
    .where('user_id', '=', userId)
    .executeTakeFirstOrThrow();

describe('roles', () => {
  it('moderator → 403 on review routes; verifier → 403 on suspend and audit log', async () => {
    const moderator = await signedInAdmin(app, ['moderator']);
    const verifier = await signedInAdmin(app, ['verifier']);
    const id = randomUUID();
    expect((await get(moderator, '/verifications')).status).toBe(403);
    expect((await get(moderator, `/verifications/${id}`)).status).toBe(403);
    expect((await post(moderator, `/verifications/${id}/approve`, rollCheck())).status).toBe(403);
    expect(
      (await post(verifier, `/advocates/${id}/suspend`, { reason: 'Long enough reason' })).status,
    ).toBe(403);
    expect((await post(verifier, `/advocates/${id}/reinstate`)).status).toBe(403);
    expect((await get(verifier, '/audit-logs')).status).toBe(403);
    expect((await get(moderator, '/me')).status).toBe(200);
  });

  it('no token → 401 on every review route', async () => {
    expect((await request(app).get(`${A}/verifications`)).status).toBe(401);
    expect(
      (await request(app).post(`${A}/verifications/${randomUUID()}/approve`).send(rollCheck()))
        .status,
    ).toBe(401);
    expect((await request(app).get(`${A}/audit-logs`)).status).toBe(401);
  });
});

describe('GET /v1/admin/verifications (queue)', () => {
  it('oldest first, keyset pages, filters; drafts and decided ones excluded', async () => {
    const verifier = await signedInAdmin(app);
    const mumbai = await insertCourt({ district: 'Mumbai', state: 'Maharashtra' });
    const delhi = await insertCourt({ district: 'New Delhi', state: 'Delhi' });
    const a = await submittedEnrolment(app, { courtId: mumbai });
    const b = await submittedEnrolment(app, { courtId: delhi, council: 'DEL' });
    const c = await submittedEnrolment(app, { courtId: mumbai });
    // a waited 30 h (overdue); order a, b, c
    await db
      .updateTable('verification_submissions')
      .set({ submitted_at: sql`now() - interval '30 hours'` })
      .where('id', '=', a.submissionId)
      .execute();
    // A draft (not listed)
    const draftOwner = await signUpWithGoogle(app, { role: 'advocate' });
    await db
      .insertInto('verification_submissions')
      .values({ advocate_id: draftOwner.user.id })
      .execute();

    const all = await get(verifier, '/verifications');
    expect(all.status).toBe(200);
    expect(all.body.items.map((i: { id: string }) => i.id)).toEqual([
      a.submissionId,
      b.submissionId,
      c.submissionId,
    ]);
    expect(all.body.items[0]).toMatchObject({
      status: 'submitted',
      advocateId: a.userId,
      rollName: 'Asha Kulkarni',
      stateBarCouncil: 'MAH',
      court: { district: 'Mumbai', state: 'Maharashtra' },
      overdue: true,
      reviewer: null,
    });
    expect(all.body.items[0].waitingSec).toBeGreaterThan(29 * 3600);
    expect(all.body.items[1].overdue).toBe(false);

    const p1 = await get(verifier, '/verifications?limit=2');
    expect(p1.body.items).toHaveLength(2);
    const p2 = await get(verifier, `/verifications?limit=2&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items.map((i: { id: string }) => i.id)).toEqual([c.submissionId]);
    expect(p2.body.nextCursor).toBeNull();

    expect((await get(verifier, '/verifications?council=DEL')).body.items).toHaveLength(1);
    expect((await get(verifier, '/verifications?state=delhi')).body.items[0].id).toBe(
      b.submissionId,
    );
    expect((await get(verifier, '/verifications?district=Mumbai')).body.items).toHaveLength(2);

    await post(verifier, `/verifications/${b.submissionId}/start-review`);
    const inReview = await get(verifier, '/verifications?status=in_review');
    expect(inReview.body.items).toHaveLength(1);
    expect(inReview.body.items[0].reviewer).toEqual({ id: verifier.id, name: 'Test Admin' });

    await post(verifier, `/verifications/${c.submissionId}/reject`, {
      reason: 'Blurred ID card photo',
    });
    expect((await get(verifier, '/verifications')).body.items).toHaveLength(2);

    const bad = await get(verifier, '/verifications?cursor=nope&status=draft');
    expect(bad.status).toBe(400);
  });
});

describe('GET /v1/admin/verifications/:id', () => {
  it('details, account, 4 working document links (decrypted), audited', async () => {
    const verifier = await signedInAdmin(app);
    const e = await submittedEnrolment(app);
    const res = await get(verifier, `/verifications/${e.submissionId}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: e.submissionId,
      status: 'submitted',
      details: { rollName: 'Asha Kulkarni', stateBarCouncil: 'MAH' },
      court: { id: e.courtId },
      account: { id: e.userId, advocateStatus: 'pending' },
      history: [],
      digitalId: null,
    });
    const docs = res.body.documents;
    for (const [key, file] of [
      ['photo', e.files.photo],
      ['certificate', e.files.cert],
      ['idFront', e.files.front],
      ['idBack', e.files.back],
    ] as const) {
      expect(docs[key].fileId).toBe(file.fileId);
      const bytes = await getBytes(app, docs[key].url);
      expect(bytes.status).toBe(200);
      expect(bytes.body.equals(file.bytes)).toBe(true);
      const ttl = (Date.parse(docs[key].expiresAt) - Date.now()) / 1000;
      expect(ttl).toBeGreaterThan(200);
      expect(ttl).toBeLessThanOrEqual(300);
    }
    const audit = await db
      .selectFrom('audit_logs')
      .selectAll()
      .where('actor_id', '=', verifier.id)
      .execute();
    expect(audit.filter((r) => r.action === 'verification.view')).toHaveLength(1);
    expect(audit.filter((r) => r.action === 'verification.file_link')).toHaveLength(4);
    expect(audit.every((r) => r.ip !== null)).toBe(true);

    const fresh = await get(
      verifier,
      `/verifications/${e.submissionId}/files/${e.files.cert.fileId}/url`,
    );
    expect(fresh.status).toBe(200);
    expect((await getBytes(app, fresh.body.url)).body.equals(e.files.cert.bytes)).toBe(true);
    expect(
      (await get(verifier, `/verifications/${e.submissionId}/files/${randomUUID()}/url`)).status,
    ).toBe(404);
  });

  it('unknown id → 404; a draft is not visible; bad id → 400', async () => {
    const verifier = await signedInAdmin(app);
    expect((await get(verifier, `/verifications/${randomUUID()}`)).status).toBe(404);
    expect((await get(verifier, '/verifications/not-a-uuid')).status).toBe(400);
    const owner = await signUpWithGoogle(app, { role: 'advocate' });
    const draft = await db
      .insertInto('verification_submissions')
      .values({ advocate_id: owner.user.id })
      .returning('id')
      .executeTakeFirstOrThrow();
    expect((await get(verifier, `/verifications/${draft.id}`)).status).toBe(404);
  });
});

describe('claims and concurrency', () => {
  it('second start-review → 409 with the reviewer; non-claimer approve → 409 REVIEW_CLAIMED; super may', async () => {
    const v1 = await signedInAdmin(app, ['verifier'], 'Priya');
    const v2 = await signedInAdmin(app, ['verifier'], 'Rahul');
    const boss = await signedInAdmin(app, ['super'], 'Boss');
    const e = await submittedEnrolment(app);

    const [r1, r2] = await Promise.all([
      post(v1, `/verifications/${e.submissionId}/start-review`),
      post(v2, `/verifications/${e.submissionId}/start-review`),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);
    const [winner, loser] = r1.status === 200 ? [v1, v2] : [v2, v1];
    const conflict = r1.status === 409 ? r1 : r2;
    expect(conflict.body.error.code).toBe('VERIFICATION_STATE_CONFLICT');
    expect(conflict.body.error.details.reviewer.id).toBe(winner.id);

    // Same claimer again: no change
    expect((await post(winner, `/verifications/${e.submissionId}/start-review`)).status).toBe(200);

    const claimed = await post(loser, `/verifications/${e.submissionId}/approve`, rollCheck());
    expect(claimed.status).toBe(409);
    expect(claimed.body.error.code).toBe('REVIEW_CLAIMED');
    const rejected = await post(loser, `/verifications/${e.submissionId}/reject`, {
      reason: 'Something is not right',
    });
    expect(rejected.body.error.code).toBe('REVIEW_CLAIMED');

    const ok = await post(boss, `/verifications/${e.submissionId}/approve`, rollCheck());
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      status: 'approved',
      advocateStatus: 'verified',
      reviewerId: boss.id,
    });
  });

  it('takeover only after 2 h, and audited', async () => {
    const v1 = await signedInAdmin(app, ['verifier'], 'Priya');
    const v2 = await signedInAdmin(app, ['verifier'], 'Rahul');
    const e = await submittedEnrolment(app);
    await post(v1, `/verifications/${e.submissionId}/start-review`);
    const early = await post(v2, `/verifications/${e.submissionId}/start-review`, {
      takeover: true,
    });
    expect(early.status).toBe(409);
    expect(early.body.error.details.takeoverAllowed).toBe(false);

    // The claim time is updated_at; back-date it with the updated_at trigger paused.
    await db.transaction().execute(async (trx) => {
      await sql`set local session_replication_role = replica`.execute(trx);
      await trx
        .updateTable('verification_submissions')
        .set({ updated_at: sql`now() - interval '3 hours'` })
        .where('id', '=', e.submissionId)
        .execute();
    });
    const noFlag = await post(v2, `/verifications/${e.submissionId}/start-review`);
    expect(noFlag.status).toBe(409);
    expect(noFlag.body.error.details.takeoverAllowed).toBe(true);
    const taken = await post(v2, `/verifications/${e.submissionId}/start-review`, {
      takeover: true,
    });
    expect(taken.status).toBe(200);
    expect(taken.body.reviewerId).toBe(v2.id);
    const row = await db
      .selectFrom('audit_logs')
      .select('meta')
      .where('action', '=', 'verification.start_review')
      .where('actor_id', '=', v2.id)
      .executeTakeFirstOrThrow();
    expect(row.meta).toMatchObject({ takeover: true, before: { reviewerId: v1.id } });
  });

  it('double approve with the same Idempotency-Key → same response, one Digital ID', async () => {
    const verifier = await signedInAdmin(app);
    const e = await submittedEnrolment(app);
    const key = randomUUID();
    const body = rollCheck();
    const first = await post(verifier, `/verifications/${e.submissionId}/approve`, body, key);
    const second = await post(verifier, `/verifications/${e.submissionId}/approve`, body, key);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual(first.body);
    const ids = await db
      .selectFrom('digital_ids')
      .selectAll()
      .where('advocate_id', '=', e.userId)
      .execute();
    expect(ids).toHaveLength(1);
    // Without the key: a plain state conflict
    const third = await post(verifier, `/verifications/${e.submissionId}/approve`, rollCheck());
    expect(third.status).toBe(409);
    expect(third.body.error.code).toBe('VERIFICATION_STATE_CONFLICT');
  });
});

describe('approve → verified + Digital ID', () => {
  it('issues the ID with a public photo copy; app sees verified on the same token; public page works', async () => {
    const verifier = await signedInAdmin(app);
    const e = await submittedEnrolment(app);
    const before = await request(app).get('/v1/advocates/me/digital-id').set(bearer(e.token));
    expect(before.status).toBe(403);
    expect(before.body.error.code).toBe('ADVOCATE_NOT_VERIFIED');

    const res = await post(verifier, `/verifications/${e.submissionId}/approve`, rollCheck());
    expect(res.status).toBe(200);
    expect(res.body.digitalId).toMatchObject({ status: 'active', hasPublicPhoto: true });
    expect(res.body.digitalId.idNumber).toMatch(DIGITAL_ID_NUMBER_PATTERN);
    expect(res.body.digitalId.idNumber).toMatch(/^ADV-MAH-\d{2}-/);

    const me = await request(app).get('/v1/me').set(bearer(e.token));
    expect(me.body.user.advocateStatus).toBe('verified');
    const view = await request(app).get('/v1/advocates/me/verification').set(bearer(e.token));
    expect(view.body).toMatchObject({
      status: 'verified',
      submissionStatus: 'approved',
      lastDecision: { status: 'approved' },
    });
    expect(view.body.timeline[3].at).toEqual(expect.any(String));

    const mine = await request(app).get('/v1/advocates/me/digital-id').set(bearer(e.token));
    expect(mine.status).toBe(200);
    expect(mine.body).toEqual({
      idNumber: res.body.digitalId.idNumber,
      qrUrl: expect.stringMatching(/^https:\/\/api\.advsos360\.com\/v\/[A-Za-z0-9_-]{22}$/),
      issuedAt: expect.any(String),
      status: 'active',
      walletPassUrl: null,
    });
    const row = await db
      .selectFrom('digital_ids')
      .selectAll()
      .where('advocate_id', '=', e.userId)
      .executeTakeFirstOrThrow();
    expect(mine.body.qrUrl.endsWith(row.qr_token)).toBe(true);

    // The public photo: a separate, unencrypted file with the same bytes; not in the quota
    const photo = await db
      .selectFrom('files')
      .selectAll()
      .where('id', '=', row.photo_file_id as string)
      .executeTakeFirstOrThrow();
    expect(photo).toMatchObject({ purpose: 'public_photo', encrypted: false, owner_id: e.userId });
    expect(photo.id).not.toBe(e.files.photo.fileId);

    const qrToken = row.qr_token;
    const pub = await request(app).get(`/v1/public/verify/${qrToken}`);
    expect(pub.status).toBe(200);
    expect(pub.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(pub.body).toMatchObject({
      status: 'verified',
      name: 'Asha Kulkarni',
      stateBarCouncil: 'Maharashtra & Goa',
      idNumber: res.body.digitalId.idNumber,
    });
    expect(Object.keys(pub.body).sort()).toEqual(
      [
        'enrolmentNo',
        'idNumber',
        'name',
        'photoUrl',
        'stateBarCouncil',
        'status',
        'verifiedSince',
      ].sort(),
    );
    const json = JSON.stringify(pub.body);
    expect(json).not.toContain(e.userId);
    expect(json).not.toContain('@');
    expect(json).not.toContain(e.files.photo.fileId);
    const img = await getBytes(app, pub.body.photoUrl);
    expect(img.status).toBe(200);
    expect(img.body.equals(e.files.photo.bytes)).toBe(true);

    const page = await request(app).get(`/v/${qrToken}`);
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toMatch(/text\/html/);
    expect(page.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect(page.text).toContain('Verified advocate');
    expect(page.text).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(page.text).not.toContain('<script');

    expect(await actions()).toEqual(
      expect.arrayContaining(['verification.approve', 'digital_id.issue']),
    );
  });
});

describe('reject → fix → resubmit (9a)', () => {
  it('validates; the app keeps showing the reason on the new draft; resubmit works', async () => {
    const verifier = await signedInAdmin(app);
    const e = await submittedEnrolment(app);
    const tooShort = await post(verifier, `/verifications/${e.submissionId}/reject`, {
      reason: 'No',
    });
    expect(tooShort.status).toBe(400);
    const badField = await post(verifier, `/verifications/${e.submissionId}/reject`, {
      reason: 'The ID card is blurred.',
      fieldsToFix: ['selfie'],
    });
    expect(badField.status).toBe(400);
    expect(badField.body.error.details.fields[0].path).toMatch(/^fieldsToFix/);

    const res = await post(verifier, `/verifications/${e.submissionId}/reject`, {
      reason: 'The ID card is blurred.',
      fieldsToFix: ['idCard'],
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'rejected', advocateStatus: 'rejected' });

    // The advocate fixes one step: a new draft, the rejection stays visible
    const fix = await request(app)
      .put('/v1/advocates/me/verification/certificate')
      .set(bearer(e.token))
      .send({ fileId: e.files.cert.fileId });
    expect(fix.status).toBe(200);
    expect(fix.body).toMatchObject({
      status: 'rejected',
      submissionStatus: 'draft',
      rejectReason: 'The ID card is blurred.',
      fieldsToFix: ['idCard'],
      lastDecision: { status: 'rejected', reviewedAt: expect.any(String) },
    });
    expect(fix.body.reviewedAt).toBe(fix.body.lastDecision.reviewedAt);

    const again = await request(app)
      .post('/v1/advocates/me/verification/submit')
      .set(bearer(e.token))
      .send();
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      status: 'pending',
      submissionStatus: 'submitted',
      rejectReason: null,
      fieldsToFix: [],
      lastDecision: { status: 'rejected' },
    });

    // The new submission shows the earlier one in its history
    const sub = await db
      .selectFrom('verification_submissions')
      .select('id')
      .where('advocate_id', '=', e.userId)
      .where('status', '=', 'submitted')
      .executeTakeFirstOrThrow();
    const detail = await get(verifier, `/verifications/${sub.id}`);
    expect(detail.body.history).toHaveLength(1);
    expect(detail.body.history[0]).toMatchObject({
      status: 'rejected',
      rejectReason: 'The ID card is blurred.',
      reviewer: { id: verifier.id },
    });
  });
});

describe('suspend / reinstate (super)', () => {
  it('suspend ends sessions and revokes the ID; reinstate brings the same QR back', async () => {
    const boss = await signedInAdmin(app, ['super']);
    const e = await submittedEnrolment(app);
    await post(boss, `/verifications/${e.submissionId}/approve`, rollCheck());
    const id = await db
      .selectFrom('digital_ids')
      .selectAll()
      .where('advocate_id', '=', e.userId)
      .executeTakeFirstOrThrow();
    const oldPhoto = (await request(app).get(`/v1/public/verify/${id.qr_token}`)).body.photoUrl;

    const short = await post(boss, `/advocates/${e.userId}/suspend`, { reason: 'short' });
    expect(short.status).toBe(400);
    const res = await post(boss, `/advocates/${e.userId}/suspend`, {
      reason: 'Complaint from the State Bar Council',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      advocateStatus: 'suspended',
      digitalId: { status: 'revoked' },
    });

    // token_version bumped: the old token is refused
    expect((await request(app).get('/v1/me').set(bearer(e.token))).status).toBe(401);
    const pub = await request(app).get(`/v1/public/verify/${id.qr_token}`);
    expect(pub.body).toMatchObject({ status: 'suspended', photoUrl: null });
    expect((await getBytes(app, oldPhoto)).status).toBe(404); // the public copy is gone
    const page = await request(app).get(`/v/${id.qr_token}`);
    expect(page.text).toContain('Suspended');
    expect(page.text).not.toContain('<img');

    const again = await post(boss, `/advocates/${e.userId}/suspend`, {
      reason: 'Second suspension',
    });
    expect(again.status).toBe(409);

    const back = await post(boss, `/advocates/${e.userId}/reinstate`);
    expect(back.status).toBe(200);
    expect(back.body).toMatchObject({
      advocateStatus: 'verified',
      digitalId: { status: 'active', hasPublicPhoto: true },
    });
    const after = await request(app).get(`/v1/public/verify/${id.qr_token}`);
    expect(after.body).toMatchObject({ status: 'verified', idNumber: id.id_number });
    expect((await getBytes(app, after.body.photoUrl)).body.equals(e.files.photo.bytes)).toBe(true);
    expect(await actions()).toEqual(
      expect.arrayContaining([
        'advocate.suspend',
        'digital_id.revoke',
        'advocate.reinstate',
        'digital_id.restore',
      ]),
    );
    expect((await profileOf(e.userId)).suspended_at).toBeNull();
  });

  it('unknown advocate / a client → 404; GET advocate is audited', async () => {
    const boss = await signedInAdmin(app, ['super']);
    const client = await signUpWithGoogle(app, { role: 'client' });
    expect(
      (await post(boss, `/advocates/${randomUUID()}/suspend`, { reason: 'Long enough reason' }))
        .status,
    ).toBe(404);
    expect((await get(boss, `/advocates/${client.user.id}`)).status).toBe(404);
    const e = await submittedEnrolment(app);
    const view = await get(boss, `/advocates/${e.userId}`);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ id: e.userId, advocateStatus: 'pending', digitalId: null });
    expect(await actions()).toContain('advocate.view');
  });
});

describe('GET /v1/admin/audit-logs (super)', () => {
  it('newest first, filters, pages', async () => {
    const boss = await signedInAdmin(app, ['super']);
    const e = await submittedEnrolment(app);
    await get(boss, `/verifications/${e.submissionId}`);
    const all = await get(boss, '/audit-logs?limit=3');
    expect(all.status).toBe(200);
    expect(all.body.items).toHaveLength(3);
    const times = all.body.items.map((i: { createdAt: string }) => Date.parse(i.createdAt));
    expect([...times].sort((x, y) => y - x)).toEqual(times);
    const seen = new Set<string>(all.body.items.map((i: { id: string }) => i.id));
    let cursor = all.body.nextCursor;
    while (cursor) {
      const page = await get(boss, `/audit-logs?limit=3&cursor=${cursor}`);
      for (const item of page.body.items) {
        expect(seen.has(item.id)).toBe(false);
        seen.add(item.id);
      }
      cursor = page.body.nextCursor;
    }
    const total = await db
      .selectFrom('audit_logs')
      .select(db.fn.countAll().as('n'))
      .executeTakeFirstOrThrow();
    expect(seen.size).toBe(Number(total.n));

    const links = await get(boss, '/audit-logs?action=verification.file_link');
    expect(links.body.items).toHaveLength(4);
    expect(links.body.items[0]).toMatchObject({
      actorType: 'admin',
      actorId: boss.id,
      targetType: 'file',
    });
    const mine = await get(boss, `/audit-logs?targetId=${e.submissionId}`);
    expect(mine.body.items.map((i: { action: string }) => i.action)).toEqual(
      expect.arrayContaining(['verification.submit', 'verification.view']),
    );
  });
});

describe('verification document retention (180 days)', () => {
  const age = (id: string, days: number) =>
    db
      .updateTable('verification_submissions')
      .set({ reviewed_at: sql`now() - make_interval(days => ${days})` })
      .where('id', '=', id)
      .execute();
  const fileDeleted = async (id: string) =>
    (
      await db
        .selectFrom('files')
        .select('deleted_at')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).deleted_at !== null;

  it('purges decided submissions older than 180 days, keeps hashes and reused files; runs twice cleanly', async () => {
    const verifier = await signedInAdmin(app);
    // Approved 181 days ago
    const old = await submittedEnrolment(app);
    await post(verifier, `/verifications/${old.submissionId}/approve`, rollCheck());
    await age(old.submissionId, 181);
    // Rejected 181 days ago, then 3 files carried into a newer submission (only the certificate changed)
    const re = await submittedEnrolment(app);
    await post(verifier, `/verifications/${re.submissionId}/reject`, {
      reason: 'Certificate unreadable',
    });
    const newCert = await uploadFile(app, re.token, 'application/pdf');
    await request(app)
      .put('/v1/advocates/me/verification/certificate')
      .set(bearer(re.token))
      .send({ fileId: newCert.fileId });
    await request(app).post('/v1/advocates/me/verification/submit').set(bearer(re.token)).send();
    await age(re.submissionId, 181);
    // Approved 179 days ago: untouched
    const young = await submittedEnrolment(app);
    await post(verifier, `/verifications/${young.submissionId}/approve`, rollCheck());
    await age(young.submissionId, 179);

    const report = await runVerificationRetention();
    expect(report).toEqual({ submissions: 2, filesDeleted: 5, filesKept: 3 });

    const purged = await db
      .selectFrom('verification_submissions')
      .selectAll()
      .where('id', '=', old.submissionId)
      .executeTakeFirstOrThrow();
    expect(purged.documents_purged_at).not.toBeNull();
    expect(purged.status).toBe('approved');
    expect(purged.roll_check).not.toBeNull();
    expect(purged.file_hashes).toMatchObject({
      photo: { fileId: old.files.photo.fileId, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
      certificate: { fileId: old.files.cert.fileId },
      idFront: { fileId: old.files.front.fileId },
      idBack: { fileId: old.files.back.fileId },
    });
    for (const f of Object.values(old.files)) expect(await fileDeleted(f.fileId)).toBe(true);
    // The public photo copy is separate and stays
    const id = await db
      .selectFrom('digital_ids')
      .selectAll()
      .where('advocate_id', '=', old.userId)
      .executeTakeFirstOrThrow();
    expect(await fileDeleted(id.photo_file_id as string)).toBe(false);

    // Rejected one: old certificate deleted; the three carried-over files kept
    expect(await fileDeleted(re.files.cert.fileId)).toBe(true);
    for (const f of [re.files.photo, re.files.front, re.files.back]) {
      expect(await fileDeleted(f.fileId)).toBe(false);
    }
    for (const f of Object.values(young.files)) expect(await fileDeleted(f.fileId)).toBe(false);

    // The admin view of a purged submission has no links
    const detail = await get(verifier, `/verifications/${old.submissionId}`);
    expect(detail.body.documents).toEqual({
      photo: null,
      certificate: null,
      idFront: null,
      idBack: null,
    });
    expect(detail.body.documentsPurgedAt).toEqual(expect.any(String));

    expect(await runVerificationRetention()).toEqual({
      submissions: 0,
      filesDeleted: 0,
      filesKept: 0,
    });
    expect((await actions()).filter((a) => a === 'verification.documents_purged')).toHaveLength(2);
  });
});

describe('GET /v1/admin/verifications: decided ones (status filter)', () => {
  it('approved / rejected / done newest decision first; all; open stays the default queue', async () => {
    const verifier = await signedInAdmin(app);
    const a = await submittedEnrolment(app);
    const b = await submittedEnrolment(app);
    const c = await submittedEnrolment(app);
    expect(
      (await post(verifier, `/verifications/${a.submissionId}/approve`, rollCheck())).status,
    ).toBe(200);
    expect(
      (
        await post(verifier, `/verifications/${b.submissionId}/reject`, {
          reason: 'Blurred ID card photo',
        })
      ).status,
    ).toBe(200);
    // a decided 2 h ago, b 1 h ago → b is the newest decision.
    await db
      .updateTable('verification_submissions')
      .set({ reviewed_at: sql`now() - interval '2 hours'` })
      .where('id', '=', a.submissionId)
      .execute();
    await db
      .updateTable('verification_submissions')
      .set({ reviewed_at: sql`now() - interval '1 hour'` })
      .where('id', '=', b.submissionId)
      .execute();
    const ids = (r: { body: { items: { id: string }[] } }) => r.body.items.map((i) => i.id);

    const open = await get(verifier, '/verifications');
    expect(ids(open)).toEqual([c.submissionId]);
    expect(open.body.items[0]).toMatchObject({ reviewedAt: null, rejectReason: null });
    expect(ids(await get(verifier, '/verifications?status=open'))).toEqual([c.submissionId]);

    const done = await get(verifier, '/verifications?status=done');
    expect(done.status).toBe(200);
    expect(ids(done)).toEqual([b.submissionId, a.submissionId]);
    expect(done.body.items[0]).toMatchObject({
      status: 'rejected',
      rejectReason: 'Blurred ID card photo',
      reviewer: { id: verifier.id, name: 'Test Admin' },
      overdue: false,
      claimedAt: null,
    });
    expect(done.body.items[0].reviewedAt).toEqual(expect.any(String));
    expect(done.body.items[1]).toMatchObject({ status: 'approved', rejectReason: null });
    expect(done.body.items[1].waitingSec).toBeGreaterThanOrEqual(0);

    const p1 = await get(verifier, '/verifications?status=done&limit=1');
    expect(ids(p1)).toEqual([b.submissionId]);
    const p2 = await get(
      verifier,
      `/verifications?status=done&limit=1&cursor=${p1.body.nextCursor}`,
    );
    expect(ids(p2)).toEqual([a.submissionId]);
    expect(p2.body.nextCursor).toBeNull();

    expect(ids(await get(verifier, '/verifications?status=approved'))).toEqual([a.submissionId]);
    expect(ids(await get(verifier, '/verifications?status=rejected'))).toEqual([b.submissionId]);
    const all = await get(verifier, '/verifications?status=all');
    expect(new Set(ids(all))).toEqual(new Set([a.submissionId, b.submissionId, c.submissionId]));
    expect(ids(all)[0]).toBe(c.submissionId); // newest submission first

    const bad = await get(verifier, '/verifications?status=draft');
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.fields[0].path).toBe('status');
    const moderator = await signedInAdmin(app, ['moderator']);
    expect((await get(moderator, '/verifications?status=done')).status).toBe(403);
    expect((await request(app).get(`${A}/verifications?status=done`)).status).toBe(401);
  });
});

describe('GET /v1/admin/users', () => {
  it('any admin role lists clients + advocates newest first, with filters, pages and an audit row', async () => {
    const court = await insertCourt({ district: 'Pune', state: 'Maharashtra' });
    const client = await signUpWithGoogle(app, { role: 'client' });
    const enrolled = await submittedEnrolment(app, { courtId: court });
    const blank = await signUpWithGoogle(app, { role: 'advocate' });
    await db
      .updateTable('users')
      .set({ deletion_requested_at: new Date() })
      .where('id', '=', client.user.id)
      .execute();
    // Fixed creation order: client oldest, blank newest.
    for (const [id, h] of [
      [client.user.id, 3],
      [enrolled.userId, 2],
      [blank.user.id, 1],
    ] as const) {
      await db
        .updateTable('users')
        .set({ created_at: sql`now() - make_interval(hours => ${h})` })
        .where('id', '=', id)
        .execute();
    }

    const verifier = await signedInAdmin(app, ['verifier']);
    const moderator = await signedInAdmin(app, ['moderator']);
    const boss = await signedInAdmin(app, ['super']);
    const list = await get(moderator, '/users');
    expect(list.status).toBe(200);
    expect(list.body.items.map((u: { id: string }) => u.id)).toEqual([
      blank.user.id,
      enrolled.userId,
      client.user.id,
    ]);
    expect(list.body.items[0]).toMatchObject({
      role: 'advocate',
      status: 'active',
      advocate: { status: 'not_started', enrolmentNo: null, primaryCourt: null },
    });
    expect(list.body.items[0].lastSeenAt).toEqual(expect.any(String));
    expect(list.body.items[1].advocate).toMatchObject({
      status: 'pending',
      stateBarCouncil: 'Maharashtra & Goa',
      primaryCourt: { id: court },
    });
    expect(list.body.items[2]).toMatchObject({ role: 'client', advocate: null });
    expect(list.body.items[2].email).toEqual(expect.stringContaining('@'));
    expect(list.body.items[2].deletionRequestedAt).toEqual(expect.any(String));
    expect(JSON.stringify(list.body)).not.toMatch(/password|token_version|refresh/i);

    expect((await get(verifier, '/users')).status).toBe(200);
    expect((await get(boss, '/users?role=client')).body.items).toHaveLength(1);
    expect((await get(boss, '/users?role=advocate&advocateStatus=pending')).body.items[0].id).toBe(
      enrolled.userId,
    );
    expect((await get(boss, '/users?deletionRequested=true')).body.items[0].id).toBe(
      client.user.id,
    );
    expect((await get(boss, '/users?deletionRequested=false')).body.items).toHaveLength(2);
    expect((await get(boss, '/users?status=suspended')).body.items).toHaveLength(0);
    const byEmail = await get(boss, `/users?q=${encodeURIComponent(list.body.items[2].email)}`);
    expect(byEmail.body.items.map((u: { id: string }) => u.id)).toEqual([client.user.id]);

    const p1 = await get(boss, '/users?limit=2');
    expect(p1.body.items).toHaveLength(2);
    const p2 = await get(boss, `/users?limit=2&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items.map((u: { id: string }) => u.id)).toEqual([client.user.id]);
    expect(p2.body.nextCursor).toBeNull();

    const audit = await db
      .selectFrom('audit_logs')
      .select(['actor_id', 'meta'])
      .where('action', '=', 'user.list')
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    expect(audit[0]).toMatchObject({ actor_id: moderator.id, meta: { filters: {}, count: 3 } });
  });

  it('validation → 400; app token / no token → 401', async () => {
    const boss = await signedInAdmin(app, ['super']);
    const bad = await get(boss, '/users?role=admin&deletionRequested=maybe&extra=1');
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.fields.map((f: { path: string }) => f.path).sort()).toEqual(
      expect.arrayContaining(['role', 'deletionRequested']),
    );
    expect((await get(boss, '/users?cursor=nope')).status).toBe(400);
    const appUser = await signUpWithGoogle(app, { role: 'advocate' });
    expect((await request(app).get(`${A}/users`).set(bearer(appUser.accessToken))).status).toBe(
      401,
    );
    expect((await request(app).get(`${A}/users`)).status).toBe(401);
  });
});

describe('DELETE /v1/admin/users/:id + restore', () => {
  const del = (admin: TestAdmin, id: string) =>
    request(app).delete(`${A}/users/${id}`).set(as(admin));

  it('any admin deletes a client at once (tokens + login refused, audited); restore within 30 days', async () => {
    const moderator = await signedInAdmin(app, ['moderator']);
    const client = await signUpWithGoogle(app, { role: 'client' });
    // The user had asked for deletion themselves earlier: that date is kept.
    await request(app).delete('/v1/me').set(bearer(client.accessToken)).send({});
    const again = await signInWithGoogle(app, client.idToken); // a login cancels a self-request
    const res = await del(moderator, client.user.id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: client.user.id, status: 'deleted', role: 'client' });
    expect(res.body.deletedAt).toEqual(expect.any(String));
    expect(Date.parse(res.body.restorableUntil) - Date.parse(res.body.deletedAt)).toBe(
      30 * 86400e3,
    );
    expect(res.body.deletionRequestedAt).toEqual(expect.any(String));

    expect((await request(app).get('/v1/me').set(bearer(again.accessToken))).status).toBe(401);
    expect(
      (await request(app).post('/v1/auth/refresh').send({ refreshToken: again.refreshToken }))
        .status,
    ).toBe(401);
    await expect(signInWithGoogle(app, client.idToken)).rejects.toThrow(/google 401/);

    const twice = await del(moderator, client.user.id);
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('USER_ALREADY_DELETED');
    expect(
      (await get(moderator, '/users?status=deleted')).body.items.map((u: { id: string }) => u.id),
    ).toEqual([client.user.id]);

    const audit = await db
      .selectFrom('audit_logs')
      .select(['actor_id', 'target_id', 'meta'])
      .where('action', '=', 'user.delete')
      .executeTakeFirstOrThrow();
    expect(audit).toMatchObject({
      actor_id: moderator.id,
      target_id: client.user.id,
      meta: { role: 'client', before: { status: 'active' } },
    });

    const verifier = await signedInAdmin(app, ['verifier']);
    const restored = await post(verifier, `/users/${client.user.id}/restore`, {}, randomUUID());
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({
      status: 'active',
      deletedAt: null,
      restorableUntil: null,
      deletionRequestedAt: null,
    });
    const back = await signInWithGoogle(app, client.idToken);
    expect((await request(app).get('/v1/me').set(bearer(back.accessToken))).status).toBe(200);
    const notDeleted = await post(verifier, `/users/${client.user.id}/restore`);
    expect(notDeleted.status).toBe(409);
    expect(notDeleted.body.error.code).toBe('USER_NOT_DELETED');
    expect(await actions()).toEqual(expect.arrayContaining(['user.delete', 'user.restore']));
  });

  it('a verified advocate: Digital ID revoked on delete, the same ID back on restore', async () => {
    const boss = await signedInAdmin(app, ['super']);
    const e = await submittedEnrolment(app);
    await post(boss, `/verifications/${e.submissionId}/approve`, rollCheck());
    const idRow = () =>
      db
        .selectFrom('digital_ids')
        .select(['id', 'revoked_at'])
        .where('advocate_id', '=', e.userId)
        .executeTakeFirstOrThrow();
    const before = await idRow();
    expect(before.revoked_at).toBeNull();

    expect((await del(boss, e.userId)).status).toBe(200);
    expect((await idRow()).revoked_at).not.toBeNull();
    expect((await request(app).get('/v1/me').set(bearer(e.token))).status).toBe(401);

    const restored = await post(boss, `/users/${e.userId}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.advocate.status).toBe('verified');
    expect(await idRow()).toEqual({ id: before.id, revoked_at: null });
    const back = await signInWithGoogle(app, e.idToken);
    const card = await request(app)
      .get('/v1/advocates/me/digital-id')
      .set(bearer(back.accessToken));
    expect(card.status).toBe(200);
    expect(await actions()).toEqual(
      expect.arrayContaining([
        'user.delete',
        'digital_id.revoke',
        'user.restore',
        'digital_id.restore',
      ]),
    );
  });

  it('after 30 days → 409 RESTORE_WINDOW_PASSED', async () => {
    const boss = await signedInAdmin(app, ['super']);
    const client = await signUpWithGoogle(app, { role: 'client' });
    await del(boss, client.user.id);
    await db
      .updateTable('users')
      .set({ deleted_at: sql`now() - interval '31 days'` })
      .where('id', '=', client.user.id)
      .execute();
    const res = await post(boss, `/users/${client.user.id}/restore`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('RESTORE_WINDOW_PASSED');
  });

  it('bad id → 400; unknown user → 404; app token / no token → 401', async () => {
    const verifier = await signedInAdmin(app, ['verifier']);
    const client = await signUpWithGoogle(app, { role: 'client' });
    expect((await del(verifier, 'nope')).status).toBe(400);
    expect((await del(verifier, randomUUID())).status).toBe(404);
    expect((await post(verifier, `/users/${randomUUID()}/restore`)).status).toBe(404);
    expect(
      (await request(app).delete(`${A}/users/${client.user.id}`).set(bearer(client.accessToken)))
        .status,
    ).toBe(401);
    expect((await request(app).delete(`${A}/users/${client.user.id}`)).status).toBe(401);
    expect((await request(app).post(`${A}/users/${client.user.id}/restore`)).status).toBe(401);
    const row = await db
      .selectFrom('users')
      .select('status')
      .where('id', '=', client.user.id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe('active');
  });

  it('needs no reason: an old admin console that still sends one keeps working', async () => {
    const verifier = await signedInAdmin(app, ['verifier']);
    const client = await signUpWithGoogle(app, { role: 'client' });
    const res = await request(app)
      .delete(`${A}/users/${client.user.id}`)
      .set(as(verifier))
      .send({ reason: 'x' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('deleted');
  });
});

describe('POST /v1/admin/users/bulk-delete', () => {
  const bulk = (admin: TestAdmin, body: object) =>
    request(app).post(`${A}/users/bulk-delete`).set(as(admin)).send(body);

  it('deletes each listed user, skips unknown and already-deleted ids, and audits each', async () => {
    const moderator = await signedInAdmin(app, ['moderator']);
    const a = await signUpWithGoogle(app, { role: 'client' });
    const b = await signUpWithGoogle(app, { role: 'advocate' });
    const gone = await signUpWithGoogle(app, { role: 'client' });
    await request(app).delete(`${A}/users/${gone.user.id}`).set(as(moderator));
    const unknown = randomUUID();

    const res = await bulk(moderator, { ids: [a.user.id, unknown, b.user.id, gone.user.id] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      deleted: 2,
      skipped: 2,
      results: [
        { id: a.user.id, result: 'deleted' },
        { id: unknown, result: 'not_found' },
        { id: b.user.id, result: 'deleted' },
        { id: gone.user.id, result: 'already_deleted' },
      ],
    });
    for (const u of [a, b]) {
      expect((await request(app).get('/v1/me').set(bearer(u.accessToken))).status).toBe(401);
    }
    const audits = await db
      .selectFrom('audit_logs')
      .select(['target_id', 'meta'])
      .where('action', '=', 'user.delete')
      .where(sql<boolean>`meta->>'bulk' = 'true'`)
      .execute();
    expect(audits.map((r) => r.target_id).sort()).toEqual([a.user.id, b.user.id].sort());

    // Each one is restorable on its own.
    expect((await post(moderator, `/users/${a.user.id}/restore`)).status).toBe(200);
  });

  it('validates the id list; admin token required', async () => {
    const verifier = await signedInAdmin(app, ['verifier']);
    const id = randomUUID();
    for (const body of [{}, { ids: [] }, { ids: ['nope'] }, { ids: [id, id] }]) {
      const res = await bulk(verifier, body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
    const tooMany = Array.from({ length: 101 }, () => randomUUID());
    expect((await bulk(verifier, { ids: tooMany })).status).toBe(400);
    expect(
      (
        await request(app)
          .post(`${A}/users/bulk-delete`)
          .send({ ids: [id] })
      ).status,
    ).toBe(401);
  });
});
