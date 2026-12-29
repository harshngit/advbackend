import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { bearer, setAdvocateStatus } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';

const app = createApp();
beforeEach(async () => {
  await resetState();
});

async function court(name: string, kind: string, state: string) {
  return (
    await db
      .insertInto('courts')
      .values({ name, kind, state })
      .returning('id')
      .executeTakeFirstOrThrow()
  ).id;
}
type LinkOpts = {
  type?: string;
  kind?: string;
  active?: boolean;
  status?: string;
  deleted?: boolean;
};
async function link(courtId: string, title: string, url: string, o: LinkOpts = {}) {
  await db
    .insertInto('court_live_streams')
    .values({
      court_id: courtId,
      title,
      url,
      kind: o.kind ?? 'nic',
      link_type: o.type ?? 'live_stream',
      is_active: o.active ?? true,
      status: o.status ?? 'active',
      deleted_at: o.deleted ? new Date() : null,
    })
    .execute();
}

/** SC + 2 HCs + a district court; one HC has all three types plus hidden / broken / deleted. */
async function seed() {
  const sc = await court('Supreme Court of India', 'supreme_court', 'Delhi');
  const dhc = await court('High Court of Delhi', 'high_court', 'Delhi');
  const bhc = await court('Bombay High Court', 'high_court', 'Maharashtra');
  const dist = await court('District Court, Pune', 'district_court', 'Maharashtra');
  const none = await court('High Court of Sikkim', 'high_court', 'Sikkim');
  await link(sc, 'Webcast', 'https://webcast.gov.in/scindia');
  await link(dhc, 'YouTube', 'https://www.youtube.com/@dhc', { kind: 'youtube' });
  await link(dhc, 'VC links', 'https://delhihighcourt.nic.in/', { type: 'vc_link' });
  await link(dhc, 'Board', 'https://delhihighcourt.nic.in/board', { type: 'display_board' });
  await link(dhc, 'Hidden', 'https://delhihighcourt.nic.in/h', { active: false });
  await link(dhc, 'Broken', 'https://delhihighcourt.nic.in/b', { status: 'broken' });
  await link(dhc, 'Gone', 'https://delhihighcourt.nic.in/g', { deleted: true });
  await link(bhc, 'Live courts', 'https://bombayhighcourt.gov.in/live');
  await link(dist, 'Pune live', 'https://pune.dcourts.gov.in/live');
  await db
    .insertInto('court_stream_discovery')
    .values({
      court_id: none,
      homepage_url: 'https://hcs.gov.in',
      status: 'not_found',
      links_found: 0,
    })
    .execute();
  return { sc, dhc, bhc, dist, none };
}

async function advocate() {
  const a = await person(app, 'advocate', 'Adv Live Links');
  await setAdvocateStatus(a.id, 'verified');
  return a;
}

describe('17-4d live streams in court lists', () => {
  it('GET /v1/live-streams: SC first, HCs A→Z, then others; grouped by type; only active links', async () => {
    const ids = await seed();
    const client = await person(app, 'client', 'Client Live');
    const res = await request(app).get('/v1/live-streams').set(bearer(client.token));
    expect(res.status).toBe(200);
    expect(res.body.nextCursor).toBeNull();
    expect(res.body.items.map((i: { court: { name: string } }) => i.court.name)).toEqual([
      'Supreme Court of India',
      'Bombay High Court',
      'High Court of Delhi',
      'District Court, Pune',
    ]);
    const dhc = res.body.items[2];
    expect(dhc.court).toEqual({
      id: ids.dhc,
      name: 'High Court of Delhi',
      state: 'Delhi',
      type: 'high_court',
    });
    expect(dhc.links.live_stream).toEqual([
      {
        title: 'YouTube',
        url: 'https://www.youtube.com/@dhc',
        type: 'live_stream',
        platform: 'youtube',
        note: null,
      },
    ]);
    expect(dhc.links.vc_link[0]).toMatchObject({ type: 'vc_link', platform: 'website' });
    expect(dhc.links.vc_link[0].note).toContain('permission');
    expect(dhc.links.display_board[0].note).toContain('OTP');
    expect(res.body.items[0].links.vc_link).toEqual([]);

    const vc = await request(app).get('/v1/live-streams?type=vc_link').set(bearer(client.token));
    expect(vc.body.items).toHaveLength(1);
    expect(vc.body.items[0].links.live_stream).toEqual([]);
    const st = await request(app)
      .get('/v1/live-streams?state=maharashtra')
      .set(bearer(client.token));
    expect(st.body.items.map((i: { court: { id: string } }) => i.court.id)).toEqual([
      ids.bhc,
      ids.dist,
    ]);
    const q = await request(app).get('/v1/live-streams?q=bombay').set(bearer(client.token));
    expect(q.body.items).toHaveLength(1);
  });

  it('validation 400, not logged in 401', async () => {
    const client = await person(app, 'client', 'Client Live 2');
    const bad = await request(app).get('/v1/live-streams?type=tv&q=a').set(bearer(client.token));
    expect(bad.status).toBe(400);
    const paths = bad.body.error.details.fields.map((f: { path: string }) => f.path);
    expect(paths).toEqual(expect.arrayContaining(['type', 'q']));
    expect((await request(app).get('/v1/live-streams')).status).toBe(401);
    expect((await request(app).get('/v1/admin/live-streams')).status).toBe(401);
    // An app token is not an admin token.
    expect(
      (await request(app).get('/v1/admin/live-streams').set(bearer(client.token))).status,
    ).toBe(401);
  });

  it('every court list carries hasLiveStream + liveStreams (list, detail, judges, cases)', async () => {
    const ids = await seed();
    const adv = await advocate();
    const list = await request(app).get('/v1/courts?state=Delhi').set(bearer(adv.token));
    expect(list.status).toBe(200);
    const byId = Object.fromEntries(list.body.items.map((c: { id: string }) => [c.id, c]));
    expect(byId[ids.dhc]).toMatchObject({ hasLiveStream: true });
    expect(byId[ids.dhc].liveStreams.vc_link).toHaveLength(1);
    const sik = await request(app).get('/v1/courts?q=sikkim').set(bearer(adv.token));
    expect(sik.body.items[0]).toMatchObject({
      hasLiveStream: false,
      liveStreams: { live_stream: [], vc_link: [], display_board: [] },
    });

    const detail = await request(app).get(`/v1/courts/${ids.bhc}`).set(bearer(adv.token));
    expect(detail.body.hasLiveStream).toBe(true);
    expect(detail.body.liveStreams.live_stream[0].url).toBe('https://bombayhighcourt.gov.in/live');

    const judges = await request(app).get(`/v1/courts/${ids.dhc}/judges`).set(bearer(adv.token));
    expect(judges.status).toBe(200);
    expect(judges.body).toMatchObject({ hasLiveStream: true });
    expect(judges.body.liveStreams.display_board).toHaveLength(1);

    const created = await request(app)
      .post('/v1/cases')
      .set(bearer(adv.token))
      .send({ title: 'State v. Live', type: 'civil', courtId: ids.dhc });
    expect(created.status).toBe(201);
    expect(created.body.court).toMatchObject({ id: ids.dhc, hasLiveStream: true });
    const cases = await request(app).get('/v1/cases').set(bearer(adv.token));
    expect(cases.body.items[0].court.liveStreams.live_stream).toHaveLength(1);
  });

  it('admin list: hidden + broken links, discovery per court, ?status= filter', async () => {
    const ids = await seed();
    const { accessToken } = await signedInAdmin(app, ['verifier']);
    const res = await request(app).get('/v1/admin/live-streams').set(bearer(accessToken));
    expect(res.status).toBe(200);
    const names = res.body.items.map((i: { court: { name: string } }) => i.court.name);
    expect(names).toEqual([
      'Supreme Court of India',
      'Bombay High Court',
      'High Court of Delhi',
      'High Court of Sikkim',
      'District Court, Pune',
    ]);
    const dhc = res.body.items.find((i: { court: { id: string } }) => i.court.id === ids.dhc);
    expect(dhc.links.live_stream.map((l: { status: string }) => l.status).sort()).toEqual([
      'active',
      'broken',
      'hidden',
    ]);
    expect(dhc.links.live_stream[0]).toHaveProperty('id');
    const sik = res.body.items.find((i: { court: { id: string } }) => i.court.id === ids.none);
    expect(sik.discovery).toMatchObject({ status: 'not_found', homepageUrl: 'https://hcs.gov.in' });

    const broken = await request(app)
      .get('/v1/admin/live-streams?status=broken')
      .set(bearer(accessToken));
    expect(broken.body.items).toHaveLength(1);
    expect(broken.body.items[0].links.live_stream[0].title).toBe('Broken');
    const bad = await request(app)
      .get('/v1/admin/live-streams?status=gone')
      .set(bearer(accessToken));
    expect(bad.status).toBe(400);
  });
});
