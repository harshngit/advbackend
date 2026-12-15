import { createHash, randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { db } from '../../src/db/kysely.js';
import { bearer, signUpWithGoogle } from './auth.js';
import { putBytes } from './storage.js';

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** Upload → PUT → complete; returns the file id and the bytes. */
export async function uploadFile(app: Express, token: string, mime = 'image/jpeg') {
  const bytes = Buffer.from(`file-${randomUUID()}`);
  const res = await request(app)
    .post('/v1/files/uploads')
    .set(bearer(token))
    .send({ purpose: 'verification', mime, sizeBytes: bytes.length, sha256: sha256(bytes) });
  if (res.status !== 201) throw new Error(`uploads ${res.status}: ${JSON.stringify(res.body)}`);
  const put = await putBytes(app, res.body.uploadUrl, res.body.headers, bytes);
  if (!put.ok) throw new Error(`PUT ${put.status}`);
  const done = await request(app).post(`/v1/files/${res.body.fileId}/complete`).set(bearer(token));
  if (done.status !== 200) throw new Error(`complete ${done.status}`);
  return { fileId: res.body.fileId as string, bytes };
}

export async function insertCourt(
  values: { name?: string; district?: string; state?: string } = {},
) {
  const row = await db
    .insertInto('courts')
    .values({
      name: values.name ?? `District Court ${randomUUID().slice(0, 6)}`,
      kind: 'district_court',
      district: values.district ?? 'Pune',
      state: values.state ?? 'Maharashtra',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

let enrolSeq = 1000;

/** A fresh advocate with all 4 steps saved and submitted (status pending). */
export async function submittedEnrolment(
  app: Express,
  options: { courtId?: string; council?: string; rollName?: string } = {},
) {
  const auth = await signUpWithGoogle(app, { role: 'advocate' });
  const token = auth.accessToken;
  const courtId = options.courtId ?? (await insertCourt());
  const photo = await uploadFile(app, token, 'image/jpeg');
  const cert = await uploadFile(app, token, 'application/pdf');
  const front = await uploadFile(app, token, 'image/png');
  const back = await uploadFile(app, token, 'image/png');
  const base = '/v1/advocates/me/verification';
  const council = options.council ?? 'MAH';
  const steps: [string, object][] = [
    ['photo', { fileId: photo.fileId }],
    [
      'details',
      {
        rollName: options.rollName ?? 'Asha Kulkarni',
        stateBarCouncil: council,
        enrolmentNo: `${council}/${++enrolSeq}/2015`,
        primaryCourtId: courtId,
        barAssociation: 'Pune Bar Association',
        practiceAreas: ['criminal'],
      },
    ],
    ['certificate', { fileId: cert.fileId }],
    ['id-card', { frontFileId: front.fileId, backFileId: back.fileId }],
  ];
  for (const [step, body] of steps) {
    const res = await request(app).put(`${base}/${step}`).set(bearer(token)).send(body);
    if (res.status !== 200) throw new Error(`${step} ${res.status}: ${JSON.stringify(res.body)}`);
  }
  const sub = await request(app).post(`${base}/submit`).set(bearer(token)).send();
  if (sub.status !== 200) throw new Error(`submit ${sub.status}: ${JSON.stringify(sub.body)}`);
  const submission = await db
    .selectFrom('verification_submissions')
    .select('id')
    .where('advocate_id', '=', auth.user.id)
    .where('status', '=', 'submitted')
    .executeTakeFirstOrThrow();
  return {
    token,
    refreshToken: auth.refreshToken,
    idToken: auth.idToken,
    userId: auth.user.id,
    submissionId: submission.id,
    courtId,
    files: { photo, cert, front, back },
  };
}
