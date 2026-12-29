import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { bearer, setAdvocateStatus } from '../../../tests/helpers/auth.js';
import { mockCourt, offCourt, ok } from '../../../tests/helpers/court.js';
import { resetState } from '../../../tests/helpers/db.js';
import { person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { redis } from '../../lib/redis.js';
import { directoryTick, directoryTiming, splitJudges, startDirectoryRun } from './directory.js';

const app = createApp();
let court: ReturnType<typeof mockCourt>;
let judgesOf: Record<string, string> = {};

const P = '/api/partner/causelist/court-structure';
beforeEach(async () => {
  await resetState();
  await redis.del(...((await redis.keys('advo:court:dir:refresh:*')) as string[]), 'x');
  directoryTiming.gapMs = 0;
  judgesOf = { '1': 'SHRI A KUMAR', '2': 'MS B RAO AND SHRI C DEV', '3': '' };
  court = mockCourt();
  court.on((req) => {
    if (req.path === `${P}/states`) return ok([{ state: 'DL', stateName: 'Delhi' }]);
    if (req.path === `${P}/states/DL/districts`)
      return ok([{ districtCode: '7', districtName: 'New Delhi' }]);
    if (req.path === `${P}/states/DL/districts/7/complexes`)
      return ok([{ courtComplexCode: 'CX1', courtComplexName: 'Patiala House' }]);
    if (req.path === `${P}/states/DL/districts/7/complexes/CX1/courts`)
      return ok(
        Object.entries(judgesOf).map(([k, j]) => ({
          court: k,
          courtNo: k === '3' ? '10' : k,
          courtName: `Court ${k}`,
          courtDivision: 'Civil',
          judgeName: j,
        })),
      );
    return undefined;
  });
});
afterAll(() => offCourt());

async function ourCourt() {
  const r = await db
    .insertInto('courts')
    .values({
      name: 'Patiala House Courts',
      kind: 'district_court',
      district: 'New Delhi',
      state: 'Delhi',
      external_state_code: 'DL',
      external_district_code: '7',
      external_complex_code: 'CX1',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return r.id;
}
async function walk() {
  expect(await startDirectoryRun('job')).toEqual(expect.any(String));
  for (let i = 0; i < 10; i += 1) {
    const r = await directoryTick();
    if ((r as { done?: boolean }).done) return;
  }
  throw new Error('walk did not finish');
}
async function advocate() {
  const p = await person(app, 'advocate', 'Adv Judge');
  await setAdvocateStatus(p.id, 'verified');
  return p;
}

describe('17-6 judges + court directory', () => {
  it('splits judges; vacant → none', () => {
    expect(splitJudges('MS B RAO AND SHRI C DEV')).toEqual(['MS B RAO', 'SHRI C DEV']);
    for (const v of ['', ' - ', 'VACANT', 'NA', null]) expect(splitJudges(v)).toEqual([]);
  });

  it('weekly walk (free) → complexes auto-mapped, courtrooms + judges; court page sorted by court no.', async () => {
    const courtId = await ourCourt();
    const job = PERIODIC_JOBS.find((j) => j.name === 'court.directory')!;
    expect(job.schedule).toEqual({ kind: 'weekly', day: 0, at: '02:00' });
    expect(await job.run('run' as never)).toEqual({ startedRun: expect.any(String) });
    expect(await startDirectoryRun('admin')).toBeNull(); // one at a time
    for (let i = 0; i < 10; i += 1) if (((await directoryTick()) as { done?: boolean }).done) break;
    expect(court.calls).toHaveLength(4);
    const costs = await db.selectFrom('court_api_calls').select('price_paise').execute();
    expect(costs.every((c) => Number(c.price_paise) === 0)).toBe(true);
    const ext = await db.selectFrom('court_complexes_ext').selectAll().executeTakeFirstOrThrow();
    expect(ext).toMatchObject({ court_id: courtId, mapping_source: 'auto' });

    const a = await advocate();
    const res = await request(app).get(`/v1/courts/${courtId}/judges`).set(bearer(a.token));
    expect(res.status).toBe(200);
    expect(res.body.hasJudgeData).toBe(true);
    const rooms = res.body.benches[0].courtrooms;
    expect(rooms.map((r: { courtNo: string }) => r.courtNo)).toEqual(['1', '2', '10']);
    expect(rooms[1].judges).toEqual(['MS B RAO', 'SHRI C DEV']);
    expect(rooms[2]).toMatchObject({ judges: [], judgeLabel: 'Judge not listed' });
    expect(court.calls).toHaveLength(4); // fresh (< 24 h): no refresh

    const find = await request(app)
      .get(`/v1/courts/${courtId}/judges?judge=rao`)
      .set(bearer(a.token));
    expect(find.body.benches[0].courtrooms.map((r: { courtNo: string }) => r.courtNo)).toEqual([
      '2',
    ]);

    const list = await request(app).get('/v1/courts?q=patiala').set(bearer(a.token));
    expect(list.body.items[0].hasJudgeData).toBe(true);
  });

  it('on-demand refresh when older than 24 h, once per complex per 24 h; judge history kept', async () => {
    const courtId = await ourCourt();
    await walk();
    await db
      .updateTable('court_complexes_ext')
      .set({ last_synced_at: sql<Date>`now() - interval '25 hours'` })
      .execute();
    judgesOf['1'] = 'SHRI Z NEW';
    const a = await advocate();
    const r = await request(app).get(`/v1/courts/${courtId}/judges`).set(bearer(a.token));
    expect(r.body.benches[0].courtrooms[0].judges).toEqual(['SHRI Z NEW']);
    expect(court.count(/CX1\/courts$/)).toBe(2);
    await db
      .updateTable('court_complexes_ext')
      .set({ last_synced_at: sql<Date>`now() - interval '25 hours'` })
      .execute();
    await request(app).get(`/v1/courts/${courtId}/judges`).set(bearer(a.token));
    expect(court.count(/CX1\/courts$/)).toBe(2); // locked for 24 h
    const hist = await db
      .selectFrom('courtroom_judge_history as h')
      .innerJoin('courtrooms as r', 'r.id', 'h.courtroom_id')
      .select(['h.judge_names', 'h.seen_to'])
      .where('r.court_key', '=', '1')
      .orderBy('h.seen_from')
      .execute();
    expect(hist.map((h) => [h.judge_names, h.seen_to === null])).toEqual([
      [['SHRI A KUMAR'], false],
      [['SHRI Z NEW'], true],
    ]);
  });

  it('admin: mapping list, PUT link wins over auto, refresh one complex, status, sync', async () => {
    const auto = await ourCourt();
    await walk();
    const other = await db
      .insertInto('courts')
      .values({ name: 'Other Court', kind: 'district_court', state: 'Delhi' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const mod = (await signedInAdmin(app, ['moderator'])).accessToken;
    const list = await request(app)
      .get('/v1/admin/court-directory/complexes?mapped=true')
      .set(bearer(mod));
    expect(list.status).toBe(200);
    expect(list.body.items[0]).toMatchObject({
      complexCode: 'CX1',
      court: { id: auto },
      mappingSource: 'auto',
      courtrooms: 3,
      courtroomsWithJudge: 2,
    });
    const id = list.body.items[0].id;
    const put = await request(app)
      .put(`/v1/admin/court-directory/complexes/${id}/court`)
      .set(bearer(mod))
      .send({ courtId: other.id });
    expect(put.body).toMatchObject({ court: { id: other.id }, mappingSource: 'admin' });
    const refresh = await request(app)
      .post(`/v1/admin/court-directory/complexes/${id}/refresh`)
      .set(bearer(mod));
    expect(refresh.status).toBe(200);
    expect(refresh.body.court.id).toBe(other.id); // admin mapping never overwritten
    await walk();
    expect(
      (await db.selectFrom('court_complexes_ext').select('court_id').executeTakeFirstOrThrow())
        .court_id,
    ).toBe(other.id);
    const rooms = await request(app)
      .get(`/v1/admin/court-directory/complexes/${id}/courtrooms`)
      .set(bearer(mod));
    expect(rooms.status).toBe(200);
    expect(rooms.body.complex.id).toBe(id);
    expect(rooms.body.courtrooms).toHaveLength(3);
    expect(rooms.body.courtrooms.filter((r: { judges: string[] }) => r.judges.length)).toHaveLength(
      2,
    );
    expect(rooms.body.courtrooms[0]).toMatchObject({ isActive: true, history: expect.any(Array) });
    expect(
      rooms.body.courtrooms.some(
        (r: { judgeLabel: string }) => r.judgeLabel === 'Judge not listed',
      ),
    ).toBe(true);
    expect(
      (
        await request(app)
          .get(`/v1/admin/court-directory/complexes/${randomUUID()}/courtrooms`)
          .set(bearer(mod))
      ).status,
    ).toBe(404);
    expect(
      (await request(app).get(`/v1/admin/court-directory/complexes/${id}/courtrooms`)).status,
    ).toBe(401);
    const ver = (await signedInAdmin(app, ['verifier'])).accessToken;
    expect(
      (
        await request(app)
          .get(`/v1/admin/court-directory/complexes/${id}/courtrooms`)
          .set(bearer(ver))
      ).status,
    ).toBe(403);
    const status = await request(app).get('/v1/admin/court-directory/status').set(bearer(mod));
    expect(status.body).toMatchObject({
      providerEnabled: true,
      run: { status: 'done', pending: 0 },
      complexes: { total: 1, mapped: 1, adminMapped: 1 },
      courtrooms: { total: 3, withJudge: 2, judgeNotListed: 1 },
    });
    expect(
      (await request(app).post('/v1/admin/court-directory/sync').set(bearer(mod))).status,
    ).toBe(403);
    const sup = (await signedInAdmin(app, ['super'])).accessToken;
    expect(
      (await request(app).post('/v1/admin/court-directory/sync').set(bearer(sup))).status,
    ).toBe(202);
    expect(
      (await request(app).post('/v1/admin/court-directory/sync').set(bearer(sup))).status,
    ).toBe(409);
    const bad = await request(app)
      .put(`/v1/admin/court-directory/complexes/${id}/court`)
      .set(bearer(mod))
      .send({ courtId: 'x' });
    expect(bad.status).toBe(400);
    expect(
      (
        await request(app)
          .put(`/v1/admin/court-directory/complexes/${randomUUID()}/court`)
          .set(bearer(mod))
          .send({ courtId: null })
      ).status,
    ).toBe(404);
    const verifier = (await signedInAdmin(app, ['verifier'])).accessToken;
    expect(
      (await request(app).get('/v1/admin/court-directory/status').set(bearer(verifier))).status,
    ).toBe(403);
  });

  it('case judges: record judges, per-hearing judges, courtroom judge; access rules', async () => {
    const courtId = await ourCourt();
    await walk();
    await db
      .insertInto('court_establishments')
      .values({ code: 'DLND02', court_id: courtId, source: 'admin' })
      .execute();
    const a = await advocate();
    const link = await request(app)
      .post('/v1/court-cases/link')
      .set(bearer(a.token))
      .send({ cnr: 'DLND020047882015' });
    expect(link.status).toBe(201);
    const r = await request(app)
      .get(`/v1/cases/${link.body.caseId}/court-judges`)
      .set(bearer(a.token));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      caseJudges: ['Chief Metropolitan Magistrate'],
      hearingJudges: [{ date: '2016-01-05', judge: 'CMM' }],
      courtroom: { courtNo: '2', judges: ['MS B RAO', 'SHRI C DEV'] },
    });
    // eCourts "-" placeholder (seen live) → no judge, label "Judge not listed".
    await db
      .updateTable('court_case_snapshots')
      .set({ data: sql`jsonb_set(data, '{judges}', '["-"]')` })
      .where('cnr', '=', 'DLND020047882015')
      .execute();
    const dash = await request(app)
      .get(`/v1/cases/${link.body.caseId}/court-judges`)
      .set(bearer(a.token));
    expect(dash.body).toMatchObject({ caseJudges: [], caseJudgeLabel: 'Judge not listed' });
    const other = await advocate();
    expect(
      (
        await request(app)
          .get(`/v1/cases/${link.body.caseId}/court-judges`)
          .set(bearer(other.token))
      ).status,
    ).toBe(404);
    const client = await person(app, 'client', 'Client J');
    expect(
      (await request(app).get(`/v1/courts/${courtId}/judges`).set(bearer(client.token))).status,
    ).toBe(403);
    expect((await request(app).get(`/v1/courts/${courtId}/judges`)).status).toBe(401);
    expect(
      (await request(app).get(`/v1/courts/${randomUUID()}/judges`).set(bearer(a.token))).status,
    ).toBe(404);
    expect(
      (await request(app).get(`/v1/courts/${courtId}/judges?judge=x`).set(bearer(a.token))).status,
    ).toBe(400);
  });
});
