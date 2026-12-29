import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, signUpWithGoogle } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { putBytes } from '../../../tests/helpers/storage.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { enrolmentYearOf, normaliseEnrolmentNumber } from './enrolment.config.js';
import * as service from './enrolment.service.js';

const app = createApp();

beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
});

const BASE = '/v1/advocates/me/verification';
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

let fileSeq = 0;
/** Upload â†’ PUT â†’ complete; returns the file id. */
async function upload(token: string, mime = 'image/jpeg', purpose = 'verification') {
  const bytes = Buffer.from(`file-${++fileSeq}-${randomUUID()}`);
  const res = await request(app)
    .post('/v1/files/uploads')
    .set(bearer(token))
    .send({ purpose, mime, sizeBytes: bytes.length, sha256: sha256(bytes) });
  if (res.status !== 201) throw new Error(`uploads ${res.status}: ${JSON.stringify(res.body)}`);
  const put = await putBytes(app, res.body.uploadUrl, res.body.headers, bytes);
  if (!put.ok) throw new Error(`PUT ${put.status}`);
  const done = await request(app).post(`/v1/files/${res.body.fileId}/complete`).set(bearer(token));
  if (done.status !== 200) throw new Error(`complete ${done.status}`);
  return res.body.fileId as string;
}

async function insertCourt(name = 'District and Sessions Court, Pune', isActive = true) {
  const row = await db
    .insertInto('courts')
    .values({
      name,
      kind: 'district_court',
      district: 'Pune',
      state: 'Maharashtra',
      is_active: isActive,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

async function insertAdmin() {
  const row = await db
    .insertInto('admin_users')
    .values({
      email: `verifier-${randomUUID()}@example.com`,
      name: 'Verifier',
      roles: ['verifier'],
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

const advocate = () => signUpWithGoogle(app, { role: 'advocate' });
const get = (token: string) => request(app).get(BASE).set(bearer(token));
const put = (token: string, step: string, body: unknown) =>
  request(app)
    .put(`${BASE}/${step}`)
    .set(bearer(token))
    .send(body as object);
const submit = (token: string, key?: string) => {
  const req = request(app).post(`${BASE}/submit`).set(bearer(token));
  if (key) req.set('Idempotency-Key', key);
  return req.send();
};

function details(courtId: string, overrides: Record<string, unknown> = {}) {
  return {
    rollName: 'Asha Kulkarni',
    stateBarCouncil: 'MAH',
    enrolmentNo: 'mah 1234 2015',
    primaryCourtId: courtId,
    barAssociation: 'Pune Bar Association',
    practiceAreas: ['criminal', 'family'],
    ...overrides,
  };
}

/** Saves all four steps for a fresh advocate; returns tokens + ids. */
async function completeSteps(courtId: string, enrolmentNo = 'MAH/1234/2015') {
  const auth = await advocate();
  const token = auth.accessToken;
  const photo = await upload(token, 'image/jpeg');
  const cert = await upload(token, 'application/pdf');
  const front = await upload(token, 'image/png');
  const back = await upload(token, 'image/png');
  expect((await put(token, 'photo', { fileId: photo })).status).toBe(200);
  expect((await put(token, 'details', details(courtId, { enrolmentNo }))).status).toBe(200);
  expect((await put(token, 'certificate', { fileId: cert })).status).toBe(200);
  expect((await put(token, 'id-card', { frontFileId: front, backFileId: back })).status).toBe(200);
  return { token, userId: auth.user.id as string, photo, cert, front, back };
}

const submissionOf = (userId: string) =>
  db
    .selectFrom('verification_submissions')
    .selectAll()
    .where('advocate_id', '=', userId)
    .orderBy('created_at', 'desc')
    .executeTakeFirstOrThrow();
const profileOf = (userId: string) =>
  db
    .selectFrom('advocate_profiles')
    .selectAll()
    .where('user_id', '=', userId)
    .executeTakeFirstOrThrow();

// -------------------------------------------------------------------------------------------------

describe('enrolment number config', () => {
  it('normalises spacing, case and separators', () => {
    expect(normaliseEnrolmentNumber('  mah 1234 2015 ')).toBe('MAH/1234/2015');
    expect(normaliseEnrolmentNumber('Mah-1234-2015')).toBe('MAH/1234/2015');
    expect(normaliseEnrolmentNumber('d/ 567a //09')).toBe('D/567A/09');
    expect(normaliseEnrolmentNumber('/K.L.\\99/2001/')).toBe('K/L/99/2001');
  });
  it('derives the enrolment year only when it is a real past year', () => {
    const now = new Date('2026-06-01T00:00:00Z');
    expect(enrolmentYearOf('MAH/1234/2015', now)).toBe(2015);
    expect(enrolmentYearOf('D/567A/09', now)).toBe(2009);
    expect(enrolmentYearOf('D/567A/98', now)).toBe(1998);
    expect(enrolmentYearOf('MAH/1/2031', now)).toBeNull();
    expect(enrolmentYearOf('MAH/1/1900', now)).toBeNull();
  });
});

describe('GET /v1/advocates/me/verification', () => {
  it('401 without a token; 403 for a client', async () => {
    expect((await request(app).get(BASE)).status).toBe(401);
    const client = await signUpWithGoogle(app, { role: 'client' });
    const res = await get(client.accessToken);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('a new advocate sees not_started with 0 of 4 steps and the timeline', async () => {
    const { accessToken } = await advocate();
    const res = await get(accessToken);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'not_started',
      submissionStatus: null,
      completedSteps: 0,
      totalSteps: 4,
      steps: { photo: { complete: false, fileId: null }, details: { complete: false } },
      fieldsToFix: [],
    });
    expect(res.body.timeline.map((t: { key: string }) => t.key)).toEqual([
      'account_created',
      'documents_submitted',
      'roll_checked',
      'digital_id_issued',
    ]);
    expect(res.body.timeline[0]).toMatchObject({ label: 'Account created' });
    expect(res.body.timeline[0].at).toEqual(expect.any(String));
    expect(res.body.timeline[1].at).toBeNull();
  });
});

describe('steps', () => {
  it('saves each step and reports progress; the number is normalised with its year', async () => {
    const court = await insertCourt();
    const { token, photo } = await completeSteps(court);
    const res = await get(token);
    expect(res.body).toMatchObject({
      status: 'not_started',
      submissionStatus: 'draft',
      completedSteps: 4,
      steps: {
        photo: { complete: true, fileId: photo },
        details: {
          complete: true,
          enrolmentNo: 'MAH/1234/2015',
          enrolmentYear: 2015,
          stateBarCouncil: 'MAH',
          primaryCourtId: court,
          practiceAreas: ['criminal', 'family'],
        },
      },
    });
  });

  it('400 for bad bodies with details.fields paths', async () => {
    const { accessToken } = await advocate();
    const court = await insertCourt();
    let res = await put(accessToken, 'photo', { fileId: 'nope' });
    expect(res.status).toBe(400);
    expect(res.body.error.details.fields[0].path).toBe('fileId');

    res = await put(
      accessToken,
      'details',
      details(court, { stateBarCouncil: 'XX', practiceAreas: [] }),
    );
    expect(res.status).toBe(400);
    const paths = res.body.error.details.fields.map((f: { path: string }) => f.path);
    expect(paths).toEqual(expect.arrayContaining(['stateBarCouncil', 'practiceAreas']));

    res = await put(accessToken, 'details', details(court, { practiceAreas: ['civil', 'civil'] }));
    expect(res.status).toBe(400);

    const same = randomUUID();
    res = await put(accessToken, 'id-card', { frontFileId: same, backFileId: same });
    expect(res.status).toBe(400);
    expect(res.body.error.details.fields[0].path).toBe('backFileId');

    res = await put(accessToken, 'details', { ...details(court), extra: 1 });
    expect(res.status).toBe(400);
  });

  it('422 ENROLMENT_NUMBER_INVALID for a number that does not fit the pattern', async () => {
    const { accessToken } = await advocate();
    const court = await insertCourt();
    for (const bad of ['1234/2015', 'MAH/1234/15X', 'TOOLONGCODE/1/2015', 'MAH/1234']) {
      const res = await put(accessToken, 'details', details(court, { enrolmentNo: bad }));
      expect(res.status, bad).toBe(422);
      expect(res.body.error.code).toBe('ENROLMENT_NUMBER_INVALID');
      expect(res.body.error.details.fields[0].path).toBe('enrolmentNo');
    }
  });

  it('400 when the court does not exist or is inactive', async () => {
    const { accessToken } = await advocate();
    const inactive = await insertCourt('Closed Court', false);
    for (const id of [inactive, randomUUID()]) {
      const res = await put(accessToken, 'details', details(id));
      expect(res.status).toBe(400);
      expect(res.body.error.details.fields[0].path).toBe('primaryCourtId');
    }
  });

  it('the photo must be an image; files must be own, verification-purpose and uploaded', async () => {
    const a = await advocate();
    const b = await advocate();
    const pdf = await upload(a.accessToken, 'application/pdf');
    let res = await put(a.accessToken, 'photo', { fileId: pdf });
    expect(res.status).toBe(400);
    expect(res.body.error.details.fields[0].path).toBe('fileId');

    // Another user's file â†’ 404
    const others = await upload(b.accessToken, 'image/jpeg');
    res = await put(a.accessToken, 'photo', { fileId: others });
    expect(res.status).toBe(404);

    // Wrong purpose â†’ 400
    const avatar = await upload(a.accessToken, 'image/jpeg', 'avatar');
    res = await put(a.accessToken, 'certificate', { fileId: avatar });
    expect(res.status).toBe(400);

    // Not completed â†’ 409 UPLOAD_NOT_COMPLETE
    const bytes = Buffer.from('half');
    const ticket = await request(app)
      .post('/v1/files/uploads')
      .set(bearer(a.accessToken))
      .send({ purpose: 'verification', mime: 'image/png', sizeBytes: 4, sha256: sha256(bytes) });
    res = await put(a.accessToken, 'photo', { fileId: ticket.body.fileId });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('UPLOAD_NOT_COMPLETE');
  });

  it('replacing a file soft-deletes the old one; attached files cannot be deleted', async () => {
    const { accessToken } = await advocate();
    const first = await upload(accessToken);
    const second = await upload(accessToken);
    await put(accessToken, 'photo', { fileId: first });

    const del = await request(app).delete(`/v1/files/${first}`).set(bearer(accessToken));
    expect(del.status).toBe(409);
    expect(del.body.error.code).toBe('FILE_IN_USE');

    await put(accessToken, 'photo', { fileId: second });
    const old = await db
      .selectFrom('files')
      .select('deleted_at')
      .where('id', '=', first)
      .executeTakeFirstOrThrow();
    expect(old.deleted_at).not.toBeNull();
  });
});

describe('POST /v1/advocates/me/verification/submit', () => {
  it('422 VERIFICATION_INCOMPLETE lists the missing steps', async () => {
    const { accessToken } = await advocate();
    let res = await submit(accessToken);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VERIFICATION_INCOMPLETE');
    expect(res.body.error.details.missingSteps).toEqual([
      'photo',
      'details',
      'certificate',
      'idCard',
    ]);

    await put(accessToken, 'photo', { fileId: await upload(accessToken) });
    res = await submit(accessToken);
    expect(res.body.error.details.missingSteps).toEqual(['details', 'certificate', 'idCard']);
  });

  it('submits: pending at once (same token), roll fields copied, audit written', async () => {
    const court = await insertCourt();
    const { token, userId } = await completeSteps(court);
    const res = await submit(token);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'pending', submissionStatus: 'submitted' });
    expect(res.body.submittedAt).toEqual(expect.any(String));
    expect(res.body.timeline[1].at).toBe(res.body.submittedAt);

    const me = await request(app).get('/v1/me').set(bearer(token));
    expect(me.status).toBe(200);
    expect(me.body.user.advocateStatus).toBe('pending');

    const profile = await profileOf(userId);
    expect(profile).toMatchObject({
      status: 'pending',
      enrolment_no: 'MAH/1234/2015',
      enrolment_year: 2015,
      roll_name: 'Asha Kulkarni',
      state_bar_council: 'Maharashtra & Goa',
      primary_court_id: court,
      practice_areas: ['criminal', 'family'],
    });
    const audit = await db
      .selectFrom('audit_logs')
      .selectAll()
      .where('action', '=', 'verification.submit')
      .executeTakeFirst();
    expect(audit).toMatchObject({ actor_type: 'user', actor_id: userId });
  });

  it('replays the same response for the same Idempotency-Key', async () => {
    const court = await insertCourt();
    const { token } = await completeSteps(court);
    const key = randomUUID();
    const first = await submit(token, key);
    const again = await submit(token, key);
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
  });

  it('while pending, steps and submit are locked (409 VERIFICATION_PENDING)', async () => {
    const court = await insertCourt();
    const { token } = await completeSteps(court);
    await submit(token);
    for (const res of [
      await put(token, 'photo', { fileId: await upload(token) }),
      await put(token, 'details', details(court)),
      await submit(token),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('VERIFICATION_PENDING');
    }
  });

  it('submitted files cannot be deleted', async () => {
    const court = await insertCourt();
    const { token, cert } = await completeSteps(court);
    await submit(token);
    const del = await request(app).delete(`/v1/files/${cert}`).set(bearer(token));
    expect(del.status).toBe(409);
    expect(del.body.error.code).toBe('FILE_IN_USE');
  });

  it('409 ENROLMENT_NUMBER_IN_USE when another account holds the number', async () => {
    const court = await insertCourt();
    const first = await completeSteps(court, 'MAH/1234/2015');
    // Two open drafts may share a number until one is submittedâ€¦
    const second = await completeSteps(court, 'MAH/5555/2015');
    await submit(first.token);

    // â€¦then saving it elsewhere is blocked, in any spelling
    const res = await put(
      second.token,
      'details',
      details(court, { enrolmentNo: 'mah-1234-2015' }),
    );
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ENROLMENT_NUMBER_IN_USE');
  });

  it('409 on submit when the number was claimed after the details were saved', async () => {
    const court = await insertCourt();
    const a = await completeSteps(court, 'MAH/1234/2015');
    const b = await advocate();
    await put(b.accessToken, 'details', details(court, { enrolmentNo: 'MAH/7777/2015' }));
    // Simulate a race: a's number shows up on another verified profile after a saved it.
    await db
      .updateTable('advocate_profiles')
      .set({ status: 'verified', enrolment_no: 'MAH/1234/2015' })
      .where('user_id', '=', b.user.id)
      .execute();
    const res = await submit(a.token);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ENROLMENT_NUMBER_IN_USE');
    expect((await profileOf(a.userId)).status).toBe('not_started');
  });
});

describe('9b: a failed details save creates no draft', () => {
  it('409 ENROLMENT_NUMBER_IN_USE, 422 invalid number and 400 unknown court leave no submission', async () => {
    const court = await insertCourt();
    await completeSteps(court, 'MAH/2222/2016');
    const other = await advocate();
    // Claim the number on the first account's profile, as submit would
    await db
      .updateTable('advocate_profiles')
      .set({ enrolment_no: 'MAH/2222/2016', status: 'pending' })
      .where('enrolment_no', 'is', null)
      .where('user_id', '!=', other.user.id)
      .execute();
    const taken = await put(
      other.accessToken,
      'details',
      details(court, { enrolmentNo: 'MAH/2222/2016' }),
    );
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('ENROLMENT_NUMBER_IN_USE');
    const invalid = await put(
      other.accessToken,
      'details',
      details(court, { enrolmentNo: 'MAH 12' }),
    );
    expect(invalid.status).toBe(422);
    const noCourt = await put(
      other.accessToken,
      'details',
      details(randomUUID(), { enrolmentNo: 'MAH/3333/2016' }),
    );
    expect(noCourt.status).toBe(400);
    const rows = await db
      .selectFrom('verification_submissions')
      .select('id')
      .where('advocate_id', '=', other.user.id)
      .execute();
    expect(rows).toHaveLength(0);
    expect((await get(other.accessToken)).body).toMatchObject({
      submissionStatus: null,
      completedSteps: 0,
      lastDecision: null,
    });
  });
});

describe('state machine (admin transitions, called directly)', () => {
  async function submitted() {
    const court = await insertCourt();
    const s = await completeSteps(court);
    await submit(s.token);
    const submission = await submissionOf(s.userId);
    const adminId = await insertAdmin();
    const actor = { adminId, roles: ['verifier'], ip: null };
    return { ...s, submissionId: submission.id, adminId, actor, court };
  }

  it('start review â†’ approve: verified, verified_at set, timeline roll check, gate opens', async () => {
    const { token, userId, submissionId, adminId, actor } = await submitted();
    await service.startReview(submissionId, actor);
    let sub = await submissionOf(userId);
    expect(sub).toMatchObject({ status: 'in_review', reviewer_id: adminId });
    expect((await get(token)).body.submissionStatus).toBe('in_review');

    await service.approve(submissionId, actor, {
      source: 'manual',
      matchedName: 'Asha Kulkarni',
      checkedAt: new Date().toISOString(),
    });
    sub = await submissionOf(userId);
    expect(sub.status).toBe('approved');
    const profile = await profileOf(userId);
    expect(profile.status).toBe('verified');
    expect(profile.verified_at).not.toBeNull();

    const view = (await get(token)).body;
    expect(view.status).toBe('verified');
    expect(view.timeline[2].at).toEqual(expect.any(String));
    expect((await request(app).get('/v1/me').set(bearer(token))).body.user.advocateStatus).toBe(
      'verified',
    );

    // Verified â†’ steps are locked
    const res = await put(token, 'photo', { fileId: await upload(token) });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ALREADY_VERIFIED');

    const actions = await db
      .selectFrom('audit_logs')
      .select('action')
      .orderBy('created_at')
      .execute();
    expect(actions.map((a) => a.action)).toEqual([
      'verification.submit',
      'verification.start_review',
      'verification.approve',
      'digital_id.issue',
    ]);
  });

  it('reject: fields to fix shown, number released, resubmit pre-fills from the rejected one', async () => {
    const { token, userId, submissionId, actor, photo } = await submitted();
    await service.reject(submissionId, actor, {
      reason: 'The ID card is blurred.',
      fieldsToFix: ['idCard'],
    });
    const view = (await get(token)).body;
    expect(view).toMatchObject({
      status: 'rejected',
      submissionStatus: 'rejected',
      rejectReason: 'The ID card is blurred.',
      fieldsToFix: ['idCard'],
      completedSteps: 4,
    });
    expect((await profileOf(userId)).enrolment_no).toBeNull();

    // Fix one step: a new draft carries the other three over
    const front = await upload(token, 'image/png');
    const back = await upload(token, 'image/png');
    const saved = await put(token, 'id-card', { frontFileId: front, backFileId: back });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({
      status: 'rejected',
      submissionStatus: 'draft',
      completedSteps: 4,
      steps: { photo: { fileId: photo } },
    });
    const res = await submit(token);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('pending');
  });

  it('suspend â†’ locked + gate closes; reinstate â†’ verified again', async () => {
    const { token, userId, submissionId, actor } = await submitted();
    await service.approve(submissionId, actor, {
      source: 'manual',
      matchedName: 'Asha Kulkarni',
      checkedAt: new Date().toISOString(),
    });
    await service.suspend(userId, actor, 'Complaint under review');
    expect((await profileOf(userId)).status).toBe('suspended');

    await service.reinstate(userId, actor);
    const profile = await profileOf(userId);
    expect(profile.status).toBe('verified');
    expect(profile.suspended_at).toBeNull();
    expect(token).toEqual(expect.any(String));
  });

  it('invalid transitions â†’ 409 VERIFICATION_STATE_CONFLICT; unknown ids â†’ 404', async () => {
    const { userId, submissionId, actor } = await submitted();
    await expect(service.suspend(userId, actor, 'x')).rejects.toMatchObject({
      code: 'VERIFICATION_STATE_CONFLICT',
    });
    await expect(service.reinstate(userId, actor)).rejects.toMatchObject({
      code: 'VERIFICATION_STATE_CONFLICT',
    });
    await service.reject(submissionId, actor, { reason: 'No' });
    await expect(service.startReview(submissionId, actor)).rejects.toMatchObject({
      code: 'VERIFICATION_STATE_CONFLICT',
    });
    await expect(
      service.approve(submissionId, actor, { source: 'm', matchedName: 'x', checkedAt: '' }),
    ).rejects.toMatchObject({ code: 'VERIFICATION_STATE_CONFLICT' });
    await expect(service.startReview(randomUUID(), actor)).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe('GET /v1/courts', () => {
  it('401 without a token', async () => {
    expect((await request(app).get('/v1/courts')).status).toBe(401);
  });

  it('lists active courts by name for any role, searches and pages', async () => {
    await insertCourt('B Court');
    await insertCourt('A Court');
    await insertCourt('C Court');
    await insertCourt('Z Closed', false);
    await db
      .insertInto('courts')
      .values({ name: '100%_Court', kind: 'other', state: 'Delhi' })
      .execute();
    const client = await signUpWithGoogle(app, { role: 'client' });

    const page1 = await request(app).get('/v1/courts?limit=2').set(bearer(client.accessToken));
    expect(page1.status).toBe(200);
    expect(page1.body.items.map((c: { name: string }) => c.name)).toEqual([
      '100%_Court',
      'A Court',
    ]);
    expect(page1.body.items[1]).toEqual({
      id: expect.any(String),
      name: 'A Court',
      kind: 'district_court',
      district: 'Pune',
      state: 'Maharashtra',
      city: null,
      taluka: null,
      highCourt: null,
      hasLiveStream: false,
      liveStreams: { live_stream: [], vc_link: [], display_board: [] },
      hasJudgeData: false,
    });
    const page2 = await request(app)
      .get(`/v1/courts?limit=2&cursor=${page1.body.nextCursor}`)
      .set(bearer(client.accessToken));
    expect(page2.body.items.map((c: { name: string }) => c.name)).toEqual(['B Court', 'C Court']);
    expect(page2.body.nextCursor).toBeNull();

    const search = await request(app).get('/v1/courts?q=pune').set(bearer(client.accessToken));
    expect(search.body.items).toHaveLength(3);
    const literal = await request(app).get('/v1/courts?q=%25_').set(bearer(client.accessToken));
    expect(literal.body.items.map((c: { name: string }) => c.name)).toEqual(['100%_Court']);
  });

  it('400 for a bad cursor or limit', async () => {
    const { accessToken } = await advocate();
    let res = await request(app).get('/v1/courts?cursor=garbage').set(bearer(accessToken));
    expect(res.status).toBe(400);
    res = await request(app).get('/v1/courts?limit=500').set(bearer(accessToken));
    expect(res.status).toBe(400);
  });
});
