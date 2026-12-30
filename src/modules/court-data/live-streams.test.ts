import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { bearer, setAdvocateStatus } from '../../../tests/helpers/auth.js';
import { insertDelhiCourt } from '../../../tests/helpers/court.js';
import { resetState } from '../../../tests/helpers/db.js';
import { person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { streamKind } from './live-streams.js';

const app = createApp();
beforeEach(async () => {
  await resetState();
});

const admin = async (roles: string[] = ['moderator']) =>
  (await signedInAdmin(app, roles as never)).accessToken;
const create = (token: string, body: object, key?: string) => {
  const r = request(app).post('/v1/admin/court-live-streams').set(bearer(token));
  if (key) r.set('Idempotency-Key', key);
  return r.send(body);
};
const fieldPaths = (res: request.Response): string[] =>
  (res.body.error?.details?.fields ?? []).map((f: { path: string }) => f.path);

describe('17-4 official live-stream links', () => {
  it('only *.gov.in, *.nic.in or a confirmed official YouTube channel; https only', () => {
    expect(streamKind('https://delhihighcourt.nic.in/live', false)).toBe('nic');
    expect(streamKind('https://ecourts.gov.in/stream', false)).toBe('gov');
    expect(streamKind('https://www.youtube.com/@supremecourtofindia', true)).toBe('youtube');
    for (const [u, yt] of [
      ['http://delhihighcourt.nic.in/live', false],
      ['https://www.youtube.com/@somechannel', false],
      ['https://nic.in.example.com/live', false],
      ['https://evil-gov.in/live', false],
      ['https://user:pw@court.gov.in/x', false],
      ['https://court.gov.in:8443/x', false],
      ['javascript:alert(1)', true],
      ['https://vimeo.com/court', true],
    ] as const) {
      expect(() => streamKind(u, yt), u).toThrow();
    }
  });

  it('admin CRUD (audited, idempotent create) → app lists active links in order', async () => {
    const courtId = await insertDelhiCourt();
    const mod = await admin();
    const yt = await create(mod, {
      courtId,
      title: 'Court 1 (YouTube)',
      url: 'https://www.youtube.com/@delhihc',
      officialYoutube: true,
      sortOrder: 2,
    });
    expect(yt.status).toBe(201);
    expect(yt.body).toMatchObject({ kind: 'youtube', isActive: true, sortOrder: 2 });
    const key = randomUUID();
    const nic = await create(
      mod,
      { courtId, title: 'Court 2', url: 'https://delhihighcourt.nic.in/live/2', sortOrder: 1 },
      key,
    );
    expect(nic.status).toBe(201);
    const replay = await create(
      mod,
      { courtId, title: 'Court 2', url: 'https://delhihighcourt.nic.in/live/2', sortOrder: 1 },
      key,
    );
    expect(replay.body.id).toBe(nic.body.id);
    const hidden = await create(mod, {
      courtId,
      title: 'Off',
      url: 'https://x.gov.in/off',
      isActive: false,
    });
    expect(hidden.status).toBe(201);

    const adv = await person(app, 'advocate', 'Adv Live');
    await setAdvocateStatus(adv.id, 'verified');
    const list = await request(app)
      .get(`/v1/courts/${courtId}/live-streams`)
      .set(bearer(adv.token));
    expect(list.status).toBe(200);
    expect(list.body.items.map((i: { title: string }) => i.title)).toEqual([
      'Court 2',
      'Court 1 (YouTube)',
    ]);
    expect(list.body.nextCursor).toBeNull();

    // Changing to an unconfirmed YouTube link is refused; title change keeps the kind.
    const bad = await request(app)
      .patch(`/v1/admin/court-live-streams/${nic.body.id}`)
      .set(bearer(mod))
      .send({ url: 'https://youtu.be/abc' });
    expect(bad.status).toBe(400);
    expect(fieldPaths(bad)).toEqual(['url']);
    const renamed = await request(app)
      .patch(`/v1/admin/court-live-streams/${yt.body.id}`)
      .set(bearer(mod))
      .send({ title: 'Court 1' });
    expect(renamed.body).toMatchObject({ title: 'Court 1', kind: 'youtube' });
    const del = await request(app)
      .delete(`/v1/admin/court-live-streams/${yt.body.id}`)
      .set(bearer(mod));
    expect(del.status).toBe(204);
    expect(
      (await request(app).delete(`/v1/admin/court-live-streams/${yt.body.id}`).set(bearer(mod)))
        .status,
    ).toBe(404);
    const after = await request(app)
      .get(`/v1/courts/${courtId}/live-streams`)
      .set(bearer(adv.token));
    expect(after.body.items.map((i: { title: string }) => i.title)).toEqual(['Court 2']);

    const adminList = await request(app)
      .get(`/v1/admin/court-live-streams?courtId=${courtId}&limit=1`)
      .set(bearer(mod));
    expect(adminList.status).toBe(200);
    expect(adminList.body.items).toHaveLength(1);
    expect(adminList.body.nextCursor).toEqual(expect.any(String));
    const page2 = await request(app)
      .get(
        `/v1/admin/court-live-streams?courtId=${courtId}&limit=1&cursor=${adminList.body.nextCursor}`,
      )
      .set(bearer(mod));
    expect(page2.body.items[0].id).not.toBe(adminList.body.items[0].id);

    const audits = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('action', 'like', 'court_live_stream.%')
      .execute();
    expect(audits.map((a) => a.action).sort()).toEqual([
      'court_live_stream.create',
      'court_live_stream.create',
      'court_live_stream.create',
      'court_live_stream.delete',
      'court_live_stream.update',
    ]);
  });

  it('link types: vc_link / display_board, ?type= filter; *.allahabadhighcourt.in for Allahabad HC only', async () => {
    const courtId = await insertDelhiCourt();
    const ahc = await insertDelhiCourt('Allahabad High Court');
    const mod = await admin();
    const vc = await create(mod, {
      courtId: ahc,
      title: 'Daily Webex links',
      url: 'https://www.allahabadhighcourt.in/mngt/webexdetails.jsp',
      type: 'vc_link',
    });
    expect(vc.status).toBe(201);
    expect(vc.body).toMatchObject({ type: 'vc_link', kind: 'web' });
    const courtView = await create(mod, {
      courtId: ahc,
      title: 'Court View (Allahabad)',
      url: 'https://courtview2.allahabadhighcourt.in/courtview/CourtViewAllahabad.do',
      type: 'display_board',
    });
    expect(courtView.status).toBe(201);
    expect(courtView.body).toMatchObject({ type: 'display_board', kind: 'web' });
    const otherCourt = await create(mod, {
      courtId,
      title: 'Watch',
      url: 'https://www.allahabadhighcourt.in/live',
    });
    expect(otherCourt.status).toBe(400);
    expect(fieldPaths(otherCourt)).toEqual(['url']);
    const lookalike = await create(mod, {
      courtId: ahc,
      title: 'Fake',
      url: 'https://evil-allahabadhighcourt.in/live',
    });
    expect(lookalike.status).toBe(400);
    const board = await create(mod, {
      courtId,
      title: 'Display board',
      url: 'https://aphc.gov.in/Hcdbs/online_board.jsp',
      type: 'display_board',
    });
    expect(board.body.type).toBe('display_board');
    const live = await create(mod, {
      courtId,
      title: 'Live',
      url: 'https://delhihighcourt.nic.in/live',
    });
    expect(live.body.type).toBe('live_stream');
    const vcGov = await create(mod, {
      courtId,
      title: 'VC links',
      url: 'https://delhihighcourt.nic.in/vc',
      type: 'vc_link',
    });
    expect(vcGov.status).toBe(201);
    const badType = await create(mod, {
      courtId,
      title: 'X',
      url: 'https://a.gov.in/x',
      type: 'tv',
    });
    expect(fieldPaths(badType)).toEqual(['type']);
    const switchType = await request(app)
      .patch(`/v1/admin/court-live-streams/${vc.body.id}`)
      .set(bearer(mod))
      .send({ type: 'display_board' });
    expect(switchType.status).toBe(200);

    const a = await person(app, 'advocate', 'Adv Types');
    await setAdvocateStatus(a.id, 'verified');
    const all = await request(app).get(`/v1/courts/${courtId}/live-streams`).set(bearer(a.token));
    expect(all.body.items.map((i: { type: string }) => i.type).sort()).toEqual([
      'display_board',
      'live_stream',
      'vc_link',
    ]);
    const onlyVc = await request(app)
      .get(`/v1/courts/${courtId}/live-streams?type=vc_link`)
      .set(bearer(a.token));
    expect(onlyVc.body.items).toHaveLength(1);
    expect(onlyVc.body.items[0]).toMatchObject({ type: 'vc_link', platform: 'website' });
    expect(
      (await request(app).get(`/v1/courts/${courtId}/live-streams?type=tv`).set(bearer(a.token)))
        .status,
    ).toBe(400);
  });

  it('validation, roles and 401 / 403 / 404', async () => {
    const courtId = await insertDelhiCourt();
    const mod = await admin();
    const bad = await create(mod, { courtId, title: '', url: 'https://x.com', extra: 1 });
    expect(bad.status).toBe(400);
    const noCourt = await create(mod, {
      courtId: randomUUID(),
      title: 'T',
      url: 'https://a.gov.in',
    });
    expect(noCourt.status).toBe(400);
    expect(fieldPaths(noCourt)).toEqual(['courtId']);
    const verifier = await admin(['verifier']);
    expect((await create(verifier, { courtId, title: 'T', url: 'https://a.gov.in' })).status).toBe(
      403,
    );
    expect((await request(app).get('/v1/admin/court-live-streams')).status).toBe(401);
    expect(
      (
        await request(app)
          .patch(`/v1/admin/court-live-streams/${randomUUID()}`)
          .set(bearer(mod))
          .send({ title: 'x' })
      ).status,
    ).toBe(404);

    // 17-4e: public court information, any signed-in user (client, unverified advocate).
    const client = await person(app, 'client', 'Client Live');
    expect(
      (await request(app).get(`/v1/courts/${courtId}/live-streams`).set(bearer(client.token)))
        .status,
    ).toBe(200);
    const unverified = await person(app, 'advocate', 'Adv Unverified');
    expect(
      (await request(app).get(`/v1/courts/${courtId}/live-streams`).set(bearer(unverified.token)))
        .status,
    ).toBe(200);
    expect((await request(app).get(`/v1/courts/${courtId}/live-streams`)).status).toBe(401);
    const adv = await person(app, 'advocate', 'Adv Live');
    await setAdvocateStatus(adv.id, 'verified');
    expect(
      (await request(app).get(`/v1/courts/${randomUUID()}/live-streams`).set(bearer(adv.token)))
        .status,
    ).toBe(404);
    expect(
      (await request(app).get('/v1/courts/nope/live-streams').set(bearer(adv.token))).status,
    ).toBe(400);
  });
});
