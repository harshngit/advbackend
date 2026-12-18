import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { insertCourt } from '../../../tests/helpers/enrolment.js';
import { resetState } from '../../../tests/helpers/db.js';
import { call, person, responder, type Person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';

const app = createApp();
const C = '/v1/bar-directory/courts';
let pune: string;
let mumbai: string;
let empty: string;

async function adv(name: string, courtId: string | null, status = 'verified') {
  const a = await responder(app, null, { name, status });
  await db
    .updateTable('advocate_profiles')
    .set({ primary_court_id: courtId })
    .where('user_id', '=', a.id)
    .execute();
  await db
    .updateTable('users')
    .set({ email: `${a.id}@x.test` })
    .where('id', '=', a.id)
    .execute();
  return a;
}
const ids = (r: { body: { items: { id: string }[] } }) => r.body.items.map((i) => i.id);

beforeEach(async () => {
  await resetState();
  pune = await insertCourt({ name: 'Pune District Court', state: 'Maharashtra' });
  mumbai = await insertCourt({ name: 'Bombay City Civil Court', state: 'Maharashtra' });
  empty = await insertCourt({ name: 'Aurangabad District Court', state: 'Maharashtra' });
});

describe('bar directory by court (Module 20b)', () => {
  it('courts: only with listed advocates, my court first, counts include me', async () => {
    const me = await adv('Zed Me', pune);
    await adv('Anil', pune);
    await adv('Bela', mumbai);
    await adv('Unverified', mumbai, 'pending');
    const r = await call(app, me.token).get(C);
    expect(r.status).toBe(200);
    expect(r.body.nextCursor).toBeNull();
    expect(
      r.body.items.map((i: { court: { id: string }; advocateCount: number; isMine: boolean }) => [
        i.court.id,
        i.advocateCount,
        i.isMine,
      ]),
    ).toEqual([
      [pune, 2, true],
      [mumbai, 1, false],
    ]);
    expect(r.body.items.map((i: { court: { id: string } }) => i.court.id)).not.toContain(empty);
    const q = await call(app, me.token).get(`${C}?q=bombay`);
    expect(q.body.items.map((i: { court: { id: string } }) => i.court.id)).toEqual([mumbai]);
  });

  it('advocates of a court: A → Z, me included, public fields only, no unverified', async () => {
    const me = await adv('Meera', pune);
    const b = await adv('Bhavna', pune);
    const z = await adv('Zubin', pune);
    const u = await adv('Pending Pal', pune, 'pending');
    const s = await adv('Suspended Sam', pune, 'suspended');
    await adv('Elsewhere', mumbai);
    const r = await call(app, me.token).get(`${C}/${pune}/advocates`);
    expect(r.status).toBe(200);
    expect(ids(r)).toEqual([b.id, me.id, z.id]);
    expect(ids(r)).not.toContain(u.id);
    expect(ids(r)).not.toContain(s.id);
    const mine = r.body.items.find((i: { id: string }) => i.id === me.id);
    expect(mine).toMatchObject({ isMe: true, verified: true, distanceKm: null });
    expect(mine.primaryCourt.id).toBe(pune);
    const text = JSON.stringify(r.body);
    for (const p of [me, b, z]) expect(text).not.toContain(p.phone);
    expect(text).not.toContain('@x.test');
    expect(text).not.toMatch(/enrol|phone|email/i);
    // search + paging
    const q = await call(app, me.token).get(`${C}/${pune}/advocates?q=zub`);
    expect(ids(q)).toEqual([z.id]);
    const p1 = await call(app, me.token).get(`${C}/${pune}/advocates?limit=2`);
    expect(ids(p1)).toEqual([b.id, me.id]);
    const p2 = await call(app, me.token).get(
      `${C}/${pune}/advocates?limit=2&cursor=${p1.body.nextCursor}`,
    );
    expect(ids(p2)).toEqual([z.id]);
    expect(p2.body.nextCursor).toBeNull();
  });

  it('blocks either way hide the advocate (and drop the count)', async () => {
    const a1 = await adv('Anil', pune);
    const a2 = await adv('Bela', mumbai);
    expect(ids(await call(app, a2.token).get(`${C}/${pune}/advocates`))).toEqual([a1.id]);
    const blk = await call(app, a1.token).post(`/v1/users/${a2.id}/block`);
    expect([200, 201]).toContain(blk.status);
    expect(ids(await call(app, a2.token).get(`${C}/${pune}/advocates`))).toEqual([]);
    const courts = await call(app, a2.token).get(C);
    expect(courts.body.items.map((i: { court: { id: string } }) => i.court.id)).toEqual([mumbai]);
    expect(ids(await call(app, a1.token).get(`${C}/${mumbai}/advocates`))).toEqual([]);
  });

  it('permissions and validation: 401, client 403, unknown court 404, bad input 400', async () => {
    expect((await request(app).get(C)).status).toBe(401);
    const c: Person = await person(app, 'client');
    const r = await call(app, c.token).get(C);
    expect(r.status).toBe(403);
    expect((await call(app, c.token).get(`${C}/${pune}/advocates`)).status).toBe(403);
    const a = await adv('Anil', pune);
    const nf = await call(app, a.token).get(`${C}/00000000-0000-4000-8000-000000000000/advocates`);
    expect(nf.status).toBe(404);
    expect((await call(app, a.token).get(`${C}/not-a-uuid/advocates`)).status).toBe(400);
    expect((await call(app, a.token).get(`${C}?q=x`)).status).toBe(400);
    expect((await call(app, a.token).get(`${C}?cursor=zzz`)).status).toBe(400);
    expect((await call(app, a.token).get(`${C}?extra=1`)).status).toBe(400);
  });
});
