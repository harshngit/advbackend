import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { bearer, setAdvocateStatus } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { COURT_WEBSITES } from '../../config/court-websites.js';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import {
  noiseReason,
  parseRobots,
  runForCourt,
  setStreamFetcherForTests,
  streamTiming,
  type Fetched,
} from './stream-discovery.js';

const app = createApp();
const BOMBAY = COURT_WEBSITES.find((w) => w.key === 'bombay')!;
const DELHI = COURT_WEBSITES.find((w) => w.key === 'delhi')!;
const HOME = 'https://bombayhighcourt.gov.in/';
const VCONSOL = 'https://hcbombay.vconsol.com/live-courts/otp';

type Page = Partial<Fetched> | Error;
let pages: Record<string, Page>;
let calls: string[];
const html = (body: string) => ({ status: 200, contentType: 'text/html', text: body });

beforeEach(async () => {
  await resetState();
  streamTiming.gapMs = 0;
  calls = [];
  pages = {};
  setStreamFetcherForTests(async (url) => {
    calls.push(url);
    const p = pages[url];
    if (p instanceof Error) throw p;
    if (!p) return { status: 404, url, contentType: 'text/html', text: '' };
    return { status: 200, url, contentType: 'text/html', text: null, ...p };
  });
});
afterAll(() => setStreamFetcherForTests(null));

async function court(name: string, state: string) {
  await db
    .insertInto('courts')
    .values({ name, kind: 'high_court', state })
    .onConflict((oc) => oc.doNothing())
    .execute();
  return (
    await db
      .selectFrom('courts')
      .select('id')
      .where('name', '=', name)
      .where('state', '=', state)
      .executeTakeFirstOrThrow()
  ).id;
}
const bombayHome = (extra = '') =>
  html(`<nav><ul><li><a href="/">Home</a></li>
    <li><a href="/live-streaming" title="Live Streaming"><span>Live Streaming</span></a></li>
    <li><a href="https://streams-cdn.example.net/live">LIVE TELECAST</a></li>${extra}</ul></nav>`);
async function advocate() {
  const a = await person(app, 'advocate', 'Adv Stream');
  await setAdvocateStatus(a.id, 'verified');
  return a;
}

describe('17-4b live-stream link discovery', () => {
  it('finds the Bombay link behind "Live Streaming", follows the redirect, rejects an off-page domain', async () => {
    const id = await court('Bombay High Court', 'Maharashtra');
    await court('High Court of Bombay at Goa', 'Goa');
    pages[HOME] = bombayHome();
    pages['https://bombayhighcourt.gov.in/live-streaming'] = { status: 200, url: VCONSOL };
    pages['https://streams-cdn.example.net/live'] = {
      status: 200,
      url: 'https://unofficial-streams.example.com/watch',
    };
    expect(await runForCourt(BOMBAY)).toMatchObject({ courtId: id, status: 'found', links: 1 });
    const rows = await db.selectFrom('court_live_streams').selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      court_id: id,
      url: VCONSOL,
      kind: 'web',
      source: 'discovered',
      source_page_url: HOME,
      title: 'Live Streaming',
      status: 'active',
    });
    expect(calls).not.toContain(VCONSOL); // the stream page itself is never fetched
    // App: picker shows only courts with a link; the link with its label.
    const a = await advocate();
    const picker = await request(app).get('/v1/courts?hasLiveStream=true').set(bearer(a.token));
    expect(picker.body.items.map((c: { id: string }) => c.id)).toEqual([id]);
    const list = await request(app).get(`/v1/courts/${id}/live-streams`).set(bearer(a.token));
    expect(list.body.items[0]).toMatchObject({
      url: VCONSOL,
      platform: 'website',
      label: 'Official live stream from Bombay High Court',
    });
    expect(list.body.items[0].note).toContain('OTP');
    // Weekly re-run: same link, no duplicate.
    await runForCourt(BOMBAY);
    expect(await db.selectFrom('court_live_streams').select('id').execute()).toHaveLength(1);
  });

  it('drops rules PDFs, notices and single past videos; a stored one is removed on the next run', async () => {
    const id = await court('High Court of Delhi', 'Delhi');
    pages['https://delhihighcourt.nic.in/'] = html(
      '<a href="/web/live-streaming">Live Streaming</a>' +
        '<a href="/files/live_streaming_rules.pdf">Download Live Streaming Rules</a>' +
        '<a href="https://www.youtube.com/live/abc123">Live streaming of Full Court Reference to bid farewell</a>' +
        '<a href="https://www.youtube.com/@dhc-official">Live Streaming on YouTube</a>',
    );
    pages['https://delhihighcourt.nic.in/web/live-streaming'] = { status: 200 };
    pages['https://www.youtube.com/@dhc-official'] = { status: 200 };
    // A noisy row stored by the first (older) rules.
    await db
      .insertInto('court_live_streams')
      .values({
        court_id: id,
        title: 'Live Streaming Rules',
        url: 'https://delhihighcourt.nic.in/files/live_streaming_rules.pdf',
        kind: 'nic',
        source: 'discovered',
        found_href: 'https://delhihighcourt.nic.in/files/live_streaming_rules.pdf',
      })
      .execute();
    expect(await runForCourt(DELHI)).toMatchObject({ status: 'found', links: 2 });
    const live = await db
      .selectFrom('court_live_streams')
      .select('url')
      .where('deleted_at', 'is', null)
      .orderBy('url')
      .execute();
    expect(live.map((r) => r.url)).toEqual([
      'https://delhihighcourt.nic.in/web/live-streaming',
      'https://www.youtube.com/@dhc-official',
    ]);
    expect(calls).not.toContain('https://delhihighcourt.nic.in/files/live_streaming_rules.pdf');
    expect(noiseReason('Youtube Channel', 'https://www.youtube.com/channel/UCx')).toBeNull();
    expect(noiseReason('Live', 'https://www.youtube.com/watch?v=1')).toContain(
      'single YouTube video',
    );
  });

  it('stored noise is removed even when the page no longer lists it (homepage down)', async () => {
    const id = await court('High Court of Delhi', 'Delhi');
    pages['https://delhihighcourt.nic.in/'] = new Error('ETIMEDOUT');
    const row = (title: string, url: string) => ({
      court_id: id,
      title,
      url,
      kind: 'youtube',
      source: 'discovered',
      found_href: url,
    });
    await db
      .insertInto('court_live_streams')
      .values([
        row('COURT NO: 1 - Click to View Live Streaming', 'https://www.youtube.com/watch?v=a1'),
        row('District And Sessions Court, Anand', 'https://www.youtube.com/@courtsofanand'),
        row('Live Streaming', 'https://www.youtube.com/channel/UCkeep'),
      ])
      .execute();
    expect(await runForCourt(DELHI)).toMatchObject({ status: 'error' });
    const live = await db
      .selectFrom('court_live_streams')
      .select('url')
      .where('deleted_at', 'is', null)
      .execute();
    expect(live.map((r) => r.url)).toEqual(['https://www.youtube.com/channel/UCkeep']);
  });

  it('robots.txt disallow → blocked, homepage never fetched; parser picks our group', async () => {
    await court('High Court of Delhi', 'Delhi');
    pages['https://delhihighcourt.nic.in/robots.txt'] = {
      status: 200,
      contentType: 'text/plain',
      text: 'User-agent: *\nDisallow: /\n',
    };
    expect(await runForCourt(DELHI)).toMatchObject({ status: 'blocked' });
    expect(calls).toEqual(['https://delhihighcourt.nic.in/robots.txt']);
    expect(
      parseRobots('User-agent: Advo360-LinkCheck\nAllow: /\n\nUser-agent: *\nDisallow: /'),
    ).toEqual({
      allow: ['/'],
      disallow: [],
    });
  });

  it('a listing page one level deeper → bench-wise YouTube links; JS-only homepage → not_found', async () => {
    const id = await court('High Court of Delhi', 'Delhi');
    pages['https://delhihighcourt.nic.in/'] = html('<a href="/live">Live Proceedings</a>');
    pages['https://delhihighcourt.nic.in/live'] = html(
      '<a href="https://www.youtube.com/@dhc-court1">Court No. 1</a>' +
        '<a href="https://www.youtube.com/@dhc-court2">Court No. 2</a><a href="/">Home</a>',
    );
    pages['https://www.youtube.com/@dhc-court1'] = { status: 200 };
    pages['https://www.youtube.com/@dhc-court2'] = { status: 200 };
    expect(await runForCourt(DELHI)).toMatchObject({ status: 'found', links: 2 });
    const rows = await db
      .selectFrom('court_live_streams')
      .select(['url', 'kind', 'source_page_url'])
      .orderBy('url')
      .execute();
    expect(rows).toEqual([
      {
        url: 'https://www.youtube.com/@dhc-court1',
        kind: 'youtube',
        source_page_url: 'https://delhihighcourt.nic.in/live',
      },
      {
        url: 'https://www.youtube.com/@dhc-court2',
        kind: 'youtube',
        source_page_url: 'https://delhihighcourt.nic.in/live',
      },
    ]);
    await court('Bombay High Court', 'Maharashtra');
    pages[HOME] = html('<div id="app"></div><script src="/app.js"></script>');
    expect(await runForCourt(BOMBAY)).toMatchObject({ status: 'not_found' });
    expect(id).toBeTruthy();
  });

  it('weekly run: a link failing 2 checks in a row → broken (hidden from the app)', async () => {
    const id = await court('Bombay High Court', 'Maharashtra');
    pages[HOME] = bombayHome();
    pages['https://bombayhighcourt.gov.in/live-streaming'] = { status: 200, url: VCONSOL };
    await runForCourt(BOMBAY);
    pages['https://bombayhighcourt.gov.in/live-streaming'] = { status: 503 };
    await runForCourt(BOMBAY);
    const one = await db
      .selectFrom('court_live_streams')
      .select(['status', 'fail_count'])
      .executeTakeFirstOrThrow();
    expect(one).toEqual({ status: 'active', fail_count: 1 });
    await runForCourt(BOMBAY);
    const two = await db
      .selectFrom('court_live_streams')
      .select(['status', 'fail_count'])
      .executeTakeFirstOrThrow();
    expect(two).toEqual({ status: 'broken', fail_count: 2 });
    const a = await advocate();
    expect(
      (await request(app).get(`/v1/courts/${id}/live-streams`).set(bearer(a.token))).body.items,
    ).toEqual([]);
    expect(
      (await request(app).get('/v1/courts?hasLiveStream=true').set(bearer(a.token))).body.items,
    ).toEqual([]);
    // Back up → active again.
    pages['https://bombayhighcourt.gov.in/live-streaming'] = { status: 200, url: VCONSOL };
    await runForCourt(BOMBAY);
    expect(
      (await db.selectFrom('court_live_streams').select('status').executeTakeFirstOrThrow()).status,
    ).toBe('active');
  });

  it('admin: results per court, re-run one court, hidden stays hidden; access; weekly job listed', async () => {
    const id = await court('Bombay High Court', 'Maharashtra');
    pages[HOME] = bombayHome();
    pages['https://bombayhighcourt.gov.in/live-streaming'] = { status: 200, url: VCONSOL };
    const mod = (await signedInAdmin(app, ['moderator'])).accessToken;
    const run = await request(app)
      .post(`/v1/admin/court-live-streams/discovery/${id}/run`)
      .set(bearer(mod));
    expect(run.status).toBe(200);
    expect(run.body).toMatchObject({
      court: { id },
      status: 'found',
      links: [{ url: VCONSOL, source: 'discovered', sourcePageUrl: HOME, status: 'active' }],
    });
    const list = await request(app).get('/v1/admin/court-live-streams/discovery').set(bearer(mod));
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(COURT_WEBSITES.length);
    const bombay = list.body.items.find(
      (i: { courtName: string }) => i.courtName === 'Bombay High Court',
    );
    expect(bombay.status).toBe('found');
    expect(
      list.body.items.find((i: { courtName: string }) => i.courtName === 'Patna High Court').status,
    ).toBe('missing_court');
    const linkId = run.body.links[0].id;
    const hide = await request(app)
      .patch(`/v1/admin/court-live-streams/${linkId}`)
      .set(bearer(mod))
      .send({ isActive: false });
    expect(hide.status).toBe(200);
    await runForCourt(BOMBAY);
    expect(
      (await db.selectFrom('court_live_streams').select('is_active').executeTakeFirstOrThrow())
        .is_active,
    ).toBe(false);
    const ver = (await signedInAdmin(app, ['verifier'])).accessToken;
    expect(
      (await request(app).get('/v1/admin/court-live-streams/discovery').set(bearer(ver))).status,
    ).toBe(403);
    expect((await request(app).get('/v1/admin/court-live-streams/discovery')).status).toBe(401);
    const other = await court('Some Other High Court', 'Goa');
    expect(
      (
        await request(app)
          .post(`/v1/admin/court-live-streams/discovery/${other}/run`)
          .set(bearer(mod))
      ).status,
    ).toBe(404);
    expect(
      (await request(app).post('/v1/admin/court-live-streams/discovery/nope/run').set(bearer(mod)))
        .status,
    ).toBe(400);
    expect(PERIODIC_JOBS.find((j) => j.name === 'court.live_streams')?.schedule).toEqual({
      kind: 'weekly',
      day: 0,
      at: '03:00',
    });
  });
});
