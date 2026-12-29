import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { bearer, setAdvocateStatus } from '../../../tests/helpers/auth.js';
import {
  fail,
  insertDelhiCourt,
  mockCourt,
  offCourt,
  ok,
  setFreePlan,
} from '../../../tests/helpers/court.js';
import { resetState } from '../../../tests/helpers/db.js';
import { person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { redis } from '../../lib/redis.js';

const app = createApp();
const CNR = 'DLND020047882015';
let court: ReturnType<typeof mockCourt>;

const section = (key: string, number: string, heading = 'Cheating') => ({
  act: {
    key,
    title: key === '2023/45' ? 'The Bharatiya Nyaya Sanhita, 2023' : 'The Indian Penal Code, 1860',
    state: null,
    year: 2023,
    in_force: true,
    url: 'https://indiacode.ecourtsindia.com/bns/',
  },
  section: {
    unit: 's',
    number,
    heading,
    text: 'Whoever cheats …',
    children: [],
    offence: {
      cognizable: false,
      bailable: true,
      punishment: 'Imprisonment for 3 years',
      triable_by: 'Any Magistrate.',
      offences: [],
    },
    offence_source: 'own',
    equivalents: [
      {
        key: '1860/45',
        title: 'IPC',
        unit: 's',
        number: '420',
        relation: 'close',
        direction: 'predecessor',
      },
    ],
    url: 'https://indiacode.ecourtsindia.com/bns/section/318/',
  },
});

beforeEach(async () => {
  await resetState();
  await redis.del('advo:court:acts:version');
  court = mockCourt();
  court.on((req) => {
    const p = req.path;
    if (p.endsWith('/acts/status')) return ok({ version: 22, instruments: 1, provisions: 2 });
    if (p.endsWith('/provisions'))
      return ok({
        cnr: CNR,
        provisions: [
          {
            act_as_written: 'BNS',
            act_key: '2023/45',
            unit: 's',
            number: '115(2)',
            section: section('2023/45', '115', 'Hurt'),
          },
          {
            act_as_written: 'BNS',
            act_key: '2023/45',
            unit: 's',
            number: '115(3)',
            section: section('2023/45', '115', 'Hurt'),
          },
          { act_as_written: 'Local Rules', act_key: null, unit: 's', number: '4', section: null },
        ],
      });
    if (/\/acts\/2023\/45\/sections\/318\/equivalents$/.test(p))
      return ok({
        unit: 's',
        number: '318',
        equivalents: section('2023/45', '318').section.equivalents,
      });
    if (/\/acts\/2023\/45\/sections\/999\/equivalents$/.test(p))
      return fail(404, 'EQUIVALENTS_NOT_FOUND');
    if (/\/acts\/2023\/45\/sections\/318$/.test(p)) return ok(section('2023/45', '318'));
    if (/\/acts\/2023\/45\/sections\/999$/.test(p)) return fail(404, 'SECTION_NOT_FOUND');
    if (p.endsWith('/acts/resolve'))
      return ok(
        req.query?.name === 'IPC'
          ? {
              query: 'IPC',
              match: { key: '1860/45', title: 'IPC', state: null, year: 1860 },
              candidates: [],
            }
          : {
              query: 'x',
              candidates: [
                { key: '1/1', title: 'A' },
                { key: '2/2', title: 'B' },
              ],
            },
      );
    if (p.endsWith('/acts/search'))
      return ok({
        query: 'cheating',
        total: 2,
        hits: [{ key: '2023/45', title: 'BNS', unit: 's', number: '318', heading: 'Cheating' }],
      });
    return undefined;
  });
});
afterAll(() => offCourt());

async function advocate(name = 'Adv Acts') {
  const p = await person(app, 'advocate', name);
  await setAdvocateStatus(p.id, 'verified');
  return p;
}
const get = (t: string, path: string) => request(app).get(path).set(bearer(t));
const paid = async (endpoint: string) =>
  db
    .selectFrom('court_api_calls')
    .selectAll()
    .where('endpoint', '=', endpoint)
    .where('served_from', '=', 'provider')
    .execute();

describe('17-7 sections + bare acts', () => {
  it('case provisions: charged per distinct section, stored per CNR; second advocate free', async () => {
    await insertDelhiCourt();
    const a = await advocate();
    const b = await advocate('Second');
    const ca = (
      await request(app).post('/v1/court-cases/link').set(bearer(a.token)).send({ cnr: CNR })
    ).body.caseId;
    const cb = (
      await request(app).post('/v1/court-cases/link').set(bearer(b.token)).send({ cnr: CNR })
    ).body.caseId;
    const r = await get(a.token, `/v1/cases/${ca}/court-provisions`);
    expect(r.status).toBe(200);
    expect(r.body.source).toBe('India Code (via eCourtsIndia)');
    expect(r.body.citations).toHaveLength(1);
    expect(r.body.provisions).toHaveLength(3);
    expect(r.body.provisions[0].section).toMatchObject({
      heading: 'Hurt',
      offence: { bailable: true, triableBy: 'Any Magistrate.' },
    });
    expect(r.body.provisions[2].section).toBeNull();
    const [row] = await paid('case.provisions');
    expect(row).toMatchObject({ units: 1, charged: true });
    expect(Number(row!.price_paise)).toBe(15); // 1 distinct section × ₹0.15
    expect(Number(row!.reserved_paise)).toBe(300); // 20 reserved, settled to the real count
    expect((await get(b.token, `/v1/cases/${cb}/court-provisions`)).status).toBe(200);
    expect(court.count(/\/provisions$/)).toBe(1);
    expect((await get(b.token, `/v1/cases/${ca}/court-provisions`)).status).toBe(404);
  });

  it('section: paid once for everyone per corpus version; 404 not charged', async () => {
    const a = await advocate();
    const b = await advocate('B');
    const r = await get(a.token, '/v1/acts/section?key=2023/45&number=318');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      number: '318',
      heading: 'Cheating',
      corpusVersion: '22',
      equivalents: [{ number: '420', direction: 'predecessor' }],
    });
    expect((await get(b.token, '/v1/acts/section?key=2023/45&number=318&unit=s')).status).toBe(200);
    expect(court.count(/sections\/318$/)).toBe(1);
    expect(court.count(/acts\/status$/)).toBe(1);
    expect(Number((await paid('acts.section'))[0]!.price_paise)).toBe(15);
    const missing = await get(a.token, '/v1/acts/section?key=2023/45&number=999');
    expect(missing.status).toBe(404);
    expect((await paid('acts.section')).filter((x) => x.charged)).toHaveLength(1);
  });

  it('resolve (charged only on a match), search, equivalents (404 → none, free); all cached', async () => {
    const a = await advocate();
    const m = await get(a.token, '/v1/acts/resolve?name=IPC');
    expect(m.body.match).toMatchObject({ key: '1860/45' });
    const amb = await get(a.token, '/v1/acts/resolve?name=Something%20Act');
    expect(amb.body).toMatchObject({ match: null, candidates: [{ key: '1/1' }, { key: '2/2' }] });
    const rows = await paid('acts.resolve');
    expect(rows.map((x) => x.charged).sort()).toEqual([false, true]);
    expect(Number(rows.find((x) => x.charged)!.price_paise)).toBe(60); // UNCONFIRMED placeholder
    await get(a.token, '/v1/acts/resolve?name=%20ipc%20');
    expect(court.count(/acts\/resolve$/)).toBe(2);

    const s = await get(a.token, '/v1/acts/search?q=cheating');
    expect(s.body).toMatchObject({ total: 2, hits: [{ number: '318' }] });
    await get(a.token, '/v1/acts/search?q=CHEATING');
    expect(court.count(/acts\/search$/)).toBe(1);

    const e = await get(a.token, '/v1/acts/section/equivalents?key=2023/45&number=318');
    expect(e.body.equivalents).toHaveLength(1);
    const none = await get(a.token, '/v1/acts/section/equivalents?key=2023/45&number=999');
    expect(none.status).toBe(200);
    expect(none.body.equivalents).toEqual([]);
    await get(a.token, '/v1/acts/section/equivalents?key=2023/45&number=999');
    expect(court.count(/999\/equivalents$/)).toBe(1);
  });

  it('plan limit 402 before a paid call; cached answers stay free', async () => {
    await setFreePlan({ actSectionLookupsPerMonth: 1 });
    const a = await advocate();
    expect((await get(a.token, '/v1/acts/section?key=2023/45&number=318')).status).toBe(200);
    const over = await get(a.token, '/v1/acts/search?q=cheating');
    expect(over.status).toBe(402);
    expect(court.count(/acts\/search$/)).toBe(0);
    expect((await get(a.token, '/v1/acts/section?key=2023/45&number=318')).status).toBe(200);
  });

  it('validation, 401, client 403', async () => {
    const a = await advocate();
    expect((await get(a.token, '/v1/acts/section?key=IPC&number=420')).status).toBe(400);
    expect((await get(a.token, '/v1/acts/section?key=1860/45&number=4%2020')).status).toBe(400);
    expect((await get(a.token, '/v1/acts/section?key=1860/45&number=420&unit=x')).status).toBe(400);
    expect((await get(a.token, '/v1/acts/search?q=a')).status).toBe(400);
    expect((await request(app).get('/v1/acts/search?q=cheating')).status).toBe(401);
    const c = await person(app, 'client', 'Client A');
    expect((await get(c.token, '/v1/acts/search?q=cheating')).status).toBe(403);
    expect(court.calls).toHaveLength(0);
  });
});
