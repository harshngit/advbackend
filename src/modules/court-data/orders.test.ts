import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { bearer, setAdvocateStatus } from '../../../tests/helpers/auth.js';
import {
  caseDetail,
  fail,
  insertDelhiCourt,
  mockCourt,
  offCourt,
  ok,
  setFreePlan,
  spendToday,
} from '../../../tests/helpers/court.js';
import { resetState } from '../../../tests/helpers/db.js';
import { person } from '../../../tests/helpers/people.js';
import { getBytes } from '../../../tests/helpers/storage.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { orderTexts } from './orders.js';

const app = createApp();
const CNR = 'DLND020047882015';
const PDF = Buffer.from('%PDF-1.4\n% certified copy test\n%%EOF\n');
const ORDER_TEXT = '# ORDER\n\nThe matter is adjourned to the next date.';

let court: ReturnType<typeof mockCourt>;

beforeEach(async () => {
  await resetState();
  court = mockCourt();
  court.on((req) => {
    if (/\/order-md\//.test(req.path)) {
      return ok({ pdfBase64: PDF.toString('base64'), markdownContent: '# ORDER-MD TEXT' });
    }
    if (/\/case\/[A-Z0-9]{16}$/.test(req.path)) {
      const base = caseDetail(CNR, {
        interimOrders: [
          { orderDate: '2017-10-27', description: 'COPY OF ORDER', orderUrl: 'order-1.pdf' },
        ],
        judgmentOrders: [
          { orderDate: '2018-07-07', orderType: 'JUDGMENT', orderUrl: 'order-2.pdf' },
        ],
      });
      return ok({
        ...base,
        files: { files: [{ pdfFile: `${CNR}-order-1.pdf`, markdownContent: ORDER_TEXT }] },
      });
    }
    return undefined;
  });
});
afterAll(() => offCourt());

async function advocate(name = 'Adv Orders') {
  const p = await person(app, 'advocate', name);
  await setAdvocateStatus(p.id, 'verified');
  return p;
}
const get = (token: string, path: string) => request(app).get(path).set(bearer(token));
const mdCalls = () => court.count(/order-md\//);

/** An advocate with CNR linked to a new case; returns the token, case id and order ids. */
async function linked(name?: string) {
  const a = await advocate(name);
  const res = await request(app)
    .post('/v1/court-cases/link')
    .set(bearer(a.token))
    .send({ cnr: CNR });
  expect(res.status).toBe(201);
  const list = await get(a.token, `/v1/cases/${res.body.caseId}/court-orders`);
  expect(list.status).toBe(200);
  const byFile = (f: string) =>
    list.body.items.find((o: { id: string; date: string }) => o.date === f)?.id as string;
  return {
    ...a,
    caseId: res.body.caseId as string,
    interim: byFile('2017-10-27'),
    judgment: byFile('2018-07-07'),
    list,
  };
}

describe('17-2 court orders', () => {
  it('lists orders newest first with free text from Case Detail', async () => {
    await insertDelhiCourt();
    const a = await linked();
    expect(a.list.body.nextCursor).toBeNull();
    expect(a.list.body.items.map((o: { kind: string }) => o.kind)).toEqual(['judgment', 'interim']);
    expect(a.list.body.items[1]).toMatchObject({
      hasText: true,
      pdf: { stored: false, certified: true },
      source: 'eCourts (via eCourtsIndia)',
    });
    const one = await get(a.token, `/v1/court/orders/${a.interim}`);
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({
      text: ORDER_TEXT,
      textSource: 'case_detail',
      caseId: a.caseId,
    });
    expect(mdCalls()).toBe(0);
  });

  it('matches markdown by CNR-prefixed pdfFile', () => {
    const m = orderTexts(
      {
        files: { files: [{ pdfFile: `${CNR}-order-3.pdf`, markdownContent: ' text ' }, { x: 1 }] },
      },
      ['order-3.pdf', 'order-4.pdf'],
    );
    expect([...m.entries()]).toEqual([['order-3.pdf', 'text']]);
  });

  it('PDF: first tap pays once (order-md, signed=true) and stores; later taps by anyone are free', async () => {
    await insertDelhiCourt();
    const a = await linked();
    const b = await linked('Second Adv');
    const first = await get(a.token, `/v1/court/orders/${a.judgment}/pdf`);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      servedFrom: 'provider',
      certified: true,
      sizeBytes: PDF.length,
    });
    expect(Date.parse(first.body.expiresAt) - Date.now()).toBeLessThanOrEqual(300_000);
    expect(mdCalls()).toBe(1);
    const req = court.calls.find((c) => /order-md/.test(c.path))!;
    expect(req.query).toMatchObject({ signed: 'true' });
    const bytes = await getBytes(app, first.body.url);
    expect(bytes.status).toBe(200);
    expect(bytes.body.equals(PDF)).toBe(true);

    const second = await get(b.token, `/v1/court/orders/${b.judgment}/pdf`);
    expect(second.status).toBe(200);
    expect(second.body.servedFrom).toBe('storage');
    expect(mdCalls()).toBe(1);
    // Price ₹5.25 PAYG once; downloads logged with where they came from.
    const paid = await db
      .selectFrom('court_api_calls')
      .selectAll()
      .where('endpoint', '=', 'order.md')
      .where('served_from', '=', 'provider')
      .execute();
    expect(paid).toHaveLength(1);
    expect(Number(paid[0]!.price_paise)).toBe(525);
    const logs = await db
      .selectFrom('court_order_downloads')
      .select(['served_from', 'user_id'])
      .execute();
    expect(logs.map((l) => l.served_from).sort()).toEqual(['provider', 'storage']);
    // The markdown from order-md fills the text Case Detail didn't have.
    const detail = await get(b.token, `/v1/court/orders/${b.judgment}`);
    expect(detail.body).toMatchObject({
      text: '# ORDER-MD TEXT',
      textSource: 'order_md',
      pdf: { stored: true },
    });
  });

  it('5 parallel taps → 1 provider call', async () => {
    await insertDelhiCourt();
    const a = await linked();
    court.setDelay(120);
    const all = await Promise.all(
      Array.from({ length: 5 }, () => get(a.token, `/v1/court/orders/${a.interim}/pdf`)),
    );
    expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(mdCalls()).toBe(1);
    expect(all.filter((r) => r.body.servedFrom === 'provider')).toHaveLength(1);
  });

  it('plan limit: 402 before a paid call; a stored copy is still free', async () => {
    await setFreePlan({ linkedCourtCasesMax: 5, courtOrderDownloadsPerMonth: 0 });
    await insertDelhiCourt();
    const a = await linked();
    const res = await get(a.token, `/v1/court/orders/${a.interim}/pdf`);
    expect(res.status).toBe(402);
    expect(res.body.error.code).toBe('PLAN_LIMIT_REACHED');
    expect(mdCalls()).toBe(0);
    // Someone on a paid plan fetched it → served from storage, not counted.
    await db
      .updateTable('plans')
      .set({
        entitlements: JSON.stringify({
          linkedCourtCasesMax: 5,
          courtOrderDownloadsPerMonth: 5,
        }) as never,
      })
      .execute();
    expect((await get(a.token, `/v1/court/orders/${a.interim}/pdf`)).body.servedFrom).toBe(
      'provider',
    );
    await db
      .updateTable('plans')
      .set({
        entitlements: JSON.stringify({
          linkedCourtCasesMax: 5,
          courtOrderDownloadsPerMonth: 0,
        }) as never,
      })
      .execute();
    const again = await get(a.token, `/v1/court/orders/${a.interim}/pdf`);
    expect(again.status).toBe(200);
    expect(again.body.servedFrom).toBe('storage');
  });

  it('524 → 503 COURT_ORDER_PREPARING, 404 → 422 COURT_ORDER_UNAVAILABLE; never charged', async () => {
    await insertDelhiCourt();
    const a = await linked();
    const before = Number((await spendToday())!.charged_paise);
    court.on((req) =>
      /order-md\/order-1/.test(req.path) ? fail(524, 'GATEWAY_TIMEOUT') : undefined,
    );
    court.on((req) => (/order-md\/order-2/.test(req.path) ? fail(404, 'NOT_FOUND') : undefined));
    const slow = await get(a.token, `/v1/court/orders/${a.interim}/pdf`);
    expect(slow.status).toBe(503);
    expect(slow.body.error.code).toBe('COURT_ORDER_PREPARING');
    expect(slow.headers['retry-after']).toBe('60');
    const gone = await get(a.token, `/v1/court/orders/${a.judgment}/pdf`);
    expect(gone.status).toBe(422);
    expect(gone.body.error.code).toBe('COURT_ORDER_UNAVAILABLE');
    const s = await spendToday();
    expect(Number(s!.charged_paise)).toBe(before);
    expect(Number(s!.committed_paise)).toBe(before);
  });

  it('provider off: stored copy served, otherwise 422 COURT_DATA_NOT_ENABLED', async () => {
    await insertDelhiCourt();
    const a = await linked();
    expect((await get(a.token, `/v1/court/orders/${a.interim}/pdf`)).status).toBe(200);
    offCourt();
    try {
      expect((await get(a.token, `/v1/court/orders/${a.interim}/pdf`)).body.servedFrom).toBe(
        'storage',
      );
      const off = await get(a.token, `/v1/court/orders/${a.judgment}/pdf`);
      expect(off.status).toBe(422);
      expect(off.body.error.code).toBe('COURT_DATA_NOT_ENABLED');
    } finally {
      court = mockCourt();
    }
  });

  it('ORDER_PDF_SOURCE=order (super-admin setting) uses /order/ and stores only a real PDF', async () => {
    await insertDelhiCourt();
    const a = await linked();
    const admin = await signedInAdmin(app, ['super']);
    const put = await request(app)
      .put('/v1/admin/court-data/settings')
      .set(bearer(admin.accessToken))
      .send({ orderPdfSource: 'order' });
    expect(put.status).toBe(200);
    expect(put.body.effective.orderPdfSource).toBe('order');
    court.on((req) =>
      /\/order\/order-1/.test(req.path) ? { status: 200, json: null, bytes: PDF } : undefined,
    );
    court.on((req) =>
      /\/order\/order-2/.test(req.path)
        ? ok({ filename: 'order-2.pdf', message: 'metadata' })
        : undefined,
    );
    const pdf = await get(a.token, `/v1/court/orders/${a.interim}/pdf`);
    expect(pdf.status).toBe(200);
    expect(court.count(/\/order\/order-1\.pdf$/)).toBe(1);
    const meta = await get(a.token, `/v1/court/orders/${a.judgment}/pdf`);
    expect(meta.status).toBe(422);
    expect(mdCalls()).toBe(0);
    const bad = await request(app)
      .put('/v1/admin/court-data/settings')
      .set(bearer(admin.accessToken))
      .send({ orderPdfSource: 'v1' });
    expect(bad.status).toBe(400);
  });

  it('access: 401 / client 403 / other advocate 404 / bad id 400 / unlinked 404', async () => {
    await insertDelhiCourt();
    const a = await linked();
    const other = await advocate('Other');
    const client = await person(app, 'client', 'Client One');
    expect((await request(app).get(`/v1/court/orders/${a.interim}/pdf`)).status).toBe(401);
    expect((await request(app).get(`/v1/court/orders/${a.interim}`)).status).toBe(401);
    expect((await get(client.token, `/v1/court/orders/${a.interim}`)).status).toBe(403);
    expect((await get(client.token, `/v1/court/orders/${a.interim}/pdf`)).status).toBe(403);
    expect((await get(other.token, `/v1/court/orders/${a.interim}`)).status).toBe(404);
    expect((await get(other.token, `/v1/court/orders/${a.interim}/pdf`)).status).toBe(404);
    expect((await get(other.token, `/v1/cases/${a.caseId}/court-orders`)).status).toBe(404);
    expect((await get(a.token, '/v1/court/orders/not-a-uuid')).status).toBe(400);
    expect(mdCalls()).toBe(0);
    await request(app).delete(`/v1/cases/${a.caseId}/court-link`).set(bearer(a.token));
    expect((await get(a.token, `/v1/court/orders/${a.interim}`)).status).toBe(404);
    expect((await get(a.token, `/v1/cases/${a.caseId}/court-orders`)).status).toBe(404);
  });

  it('purge: stored PDF removed 90 days after the LAST unlink; a new link stops the clock', async () => {
    await insertDelhiCourt();
    const a = await linked();
    const b = await linked('Second Adv');
    await get(a.token, `/v1/court/orders/${a.interim}/pdf`);
    const job = PERIODIC_JOBS.find((j) => j.name === 'purge.court_orders')!;
    await request(app).delete(`/v1/cases/${a.caseId}/court-link`).set(bearer(a.token));
    let row = await db
      .selectFrom('court_orders')
      .selectAll()
      .where('id', '=', a.interim)
      .executeTakeFirstOrThrow();
    expect(row.last_unlinked_at).toBeNull(); // b is still linked
    await request(app).delete(`/v1/cases/${b.caseId}/court-link`).set(bearer(b.token));
    row = await db
      .selectFrom('court_orders')
      .selectAll()
      .where('id', '=', a.interim)
      .executeTakeFirstOrThrow();
    expect(row.last_unlinked_at).not.toBeNull();
    expect(await job.run('report')).toEqual({ wouldPurge: 0 });
    await db
      .updateTable('court_orders')
      .set({ last_unlinked_at: sql<Date>`now() - interval '91 days'` })
      .execute();
    expect(await job.run('report')).toEqual({ wouldPurge: 1 });
    expect(await job.run('delete')).toEqual({ purged: 1 });
    row = await db
      .selectFrom('court_orders')
      .selectAll()
      .where('id', '=', a.interim)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ file_id: null });
    expect(row.purged_at).not.toBeNull();
    const f = await db
      .selectFrom('files')
      .select('deleted_at')
      .where('purpose', '=', 'court_order')
      .executeTakeFirstOrThrow();
    expect(f.deleted_at).not.toBeNull();
    // Linking again clears the clock.
    await request(app)
      .post(`/v1/cases/${a.caseId}/court-link`)
      .set(bearer(a.token))
      .send({ cnr: CNR });
    row = await db
      .selectFrom('court_orders')
      .selectAll()
      .where('id', '=', a.interim)
      .executeTakeFirstOrThrow();
    expect(row.last_unlinked_at).toBeNull();
  });
});
