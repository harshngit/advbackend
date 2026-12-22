import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { bearer } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { submittedEnrolment } from '../../../tests/helpers/enrolment.js';
import { call, person, responder } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { paymentProvider } from '../../lib/providers/payments.js';
import { balanceOf, grantStartingCredits, moveCredits } from './credits.service.js';

const app = createApp();
beforeEach(resetState);

const job = (name: string) => PERIODIC_JOBS.find((j) => j.name === name)!;
const ledger = (id: string) =>
  db.selectFrom('credit_ledger').selectAll().where('advocate_id', '=', id).orderBy('id').execute();
const sumOf = async (id: string) => (await ledger(id)).reduce((n, r) => n + r.delta, 0);
const grant = (id: string, no: string) =>
  db.transaction().execute((trx) => grantStartingCredits(trx, id, no));
const move = (advocateId: string, delta: number, opKey: string = randomUUID()) =>
  db
    .transaction()
    .execute((trx) =>
      moveCredits(trx, { advocateId, delta, kind: delta > 0 ? 'refund' : 'accept', opKey }),
    );

async function verified(no: string | null = null) {
  const a = await responder(app, null);
  if (no) {
    await db
      .updateTable('advocate_profiles')
      .set({ enrolment_no: no })
      .where('user_id', '=', a.id)
      .execute();
  }
  return a;
}

describe('starting credits', () => {
  it('gives 5 once per enrolment number, however it is written, also to a new account', async () => {
    const [a, b] = [await verified(), await verified()];
    expect(await grant(a.id, 'MAH/2318/2014')).toBe(true);
    expect(await grant(a.id, 'MAH/2318/2014')).toBe(false);
    expect(await grant(b.id, 'mah / 2318/2014')).toBe(false);
    expect(await balanceOf(db, a.id)).toBe(5);
    expect(await balanceOf(db, b.id)).toBe(0);
    const rows = await ledger(a.id);
    expect(rows).toMatchObject([{ kind: 'starting', delta: 5, balance_after: 5 }]);
    expect(JSON.stringify(rows)).not.toContain('2318');
  });

  it('approving an enrolment gives them in the same step', async () => {
    const verifier = await signedInAdmin(app);
    const e = await submittedEnrolment(app);
    expect(await ledger(e.userId)).toEqual([]);
    const approve = () =>
      request(app)
        .post(`/v1/admin/verifications/${e.submissionId}/approve`)
        .set(bearer(verifier.accessToken))
        .send({
          rollCheck: {
            source: 'Roll',
            matchedName: 'Test Name',
            checkedAt: new Date().toISOString(),
          },
        });
    expect((await approve()).status).toBe(200);
    expect((await approve()).status).toBe(409);
    expect(await ledger(e.userId)).toMatchObject([{ kind: 'starting', delta: 5 }]);
    expect(await job('credits.starting').run('report')).toEqual({ wallets: 0, given: 0 });
  });

  it('two grants of one number at the same moment: one wins', async () => {
    const [a, b] = [await verified(), await verified()];
    const out = await Promise.all([a, b, a, b].map((p) => grant(p.id, 'MAH/1/2014')));
    expect(out.filter(Boolean)).toHaveLength(1);
    expect((await balanceOf(db, a.id)) + (await balanceOf(db, b.id))).toBe(5);
  });

  it('backfill: verified advocates only, and a second run gives nothing', async () => {
    const a = await verified('MAH/10/2014');
    const b = await verified('MAH/11/2014');
    const pending = await responder(app, null, { status: 'pending' });
    await db
      .updateTable('advocate_profiles')
      .set({ enrolment_no: 'MAH/12/2014' })
      .where('user_id', '=', pending.id)
      .execute();
    expect(await job('credits.starting').run('report')).toEqual({ wallets: 2, given: 2 });
    expect(await job('credits.starting').run('report')).toEqual({ wallets: 0, given: 0 });
    expect([await balanceOf(db, a.id), await balanceOf(db, b.id)]).toEqual([5, 5]);
    expect(await ledger(pending.id)).toEqual([]);
  });

  it('the number keeps its "already given" after the account is gone', async () => {
    const a = await verified();
    await grant(a.id, 'MAH/20/2014');
    await db.deleteFrom('users').where('id', '=', a.id).execute();
    expect(await ledger(a.id)).toHaveLength(1);
    const again = await verified();
    expect(await grant(again.id, 'MAH/20/2014')).toBe(false);
  });
});

describe('moving credits', () => {
  it('parallel debits never overspend and the ledger always sums to the balance', async () => {
    const a = await verified();
    await grant(a.id, 'MAH/30/2014');
    const out = await Promise.allSettled(Array.from({ length: 12 }, () => move(a.id, -1)));
    expect(out.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    for (const r of out) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'CREDITS_INSUFFICIENT' });
    }
    expect(await balanceOf(db, a.id)).toBe(0);
    expect(await sumOf(a.id)).toBe(0);
    const after = (await ledger(a.id)).map((r) => r.balance_after);
    expect([...after].sort((x, y) => y - x)).toEqual([5, 4, 3, 2, 1, 0]);
    expect(await job('credits.check').run('report')).toEqual({ wrong: 0, sampleIds: [] });
  });

  it('the same operation in parallel is charged once', async () => {
    const a = await verified();
    await grant(a.id, 'MAH/31/2014');
    const out = await Promise.all(Array.from({ length: 6 }, () => move(a.id, -1, 'accept:x')));
    expect(out.filter((v) => v !== null)).toEqual([4]);
    expect(await balanceOf(db, a.id)).toBe(4);
  });

  it('a rolled back transaction moves nothing', async () => {
    const a = await verified();
    await grant(a.id, 'MAH/32/2014');
    await expect(
      db.transaction().execute(async (trx) => {
        await moveCredits(trx, { advocateId: a.id, delta: -1, kind: 'accept', opKey: 'y' });
        throw new Error('later step failed');
      }),
    ).rejects.toThrow('later step failed');
    expect(await balanceOf(db, a.id)).toBe(5);
    expect(await ledger(a.id)).toHaveLength(1);
  });

  it('the ledger can’t be changed, deleted or emptied; the balance can’t go below zero', async () => {
    const a = await verified();
    await grant(a.id, 'MAH/33/2014');
    await expect(sql`update credit_ledger set delta = 99`.execute(db)).rejects.toThrow(/never/);
    await expect(sql`delete from credit_ledger`.execute(db)).rejects.toThrow(/never/);
    await expect(sql`truncate credit_ledger`.execute(db)).rejects.toThrow(/never/);
    await expect(sql`update credit_accounts set balance = -1`.execute(db)).rejects.toThrow(/check/);
  });

  it('credits.check reports a wrong balance and repairs nothing', async () => {
    const a = await verified();
    await grant(a.id, 'MAH/34/2014');
    await sql`update credit_accounts set balance = 9`.execute(db);
    expect(await job('credits.check').run('delete')).toEqual({ wrong: 1, sampleIds: [a.id] });
    expect(await balanceOf(db, a.id)).toBe(9);
  });
});

describe('routes', () => {
  it('own wallet and history; no price anywhere', async () => {
    const a = await verified();
    await grant(a.id, 'MAH/40/2014');
    await move(a.id, -1);
    const wallet = await call(app, a.token).get('/v1/credits');
    expect(wallet.body).toEqual({ balance: 4, costPerAccept: 1 });
    const first = await call(app, a.token).get('/v1/credits/ledger?limit=1');
    expect(first.body.items).toMatchObject([{ kind: 'accept', delta: -1, balanceAfter: 4 }]);
    const next = await call(app, a.token).get(
      `/v1/credits/ledger?limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`,
    );
    expect(next.body).toMatchObject({ items: [{ kind: 'starting', delta: 5 }], nextCursor: null });
    expect(JSON.stringify([wallet.body, first.body, next.body])).not.toMatch(/price|pack|paise/i);
    const b = await verified();
    expect((await call(app, b.token).get('/v1/credits')).body.balance).toBe(0);
    expect((await call(app, b.token).get('/v1/credits/ledger')).body.items).toEqual([]);
    expect((await call(app, a.token).get('/v1/credits/ledger?limit=0')).status).toBe(400);
  });

  it('nothing sells credits: no route, no price in the API, and the provider is off', async () => {
    const a = await verified();
    for (const path of ['/v1/credits/packs', '/v1/credits/purchases', '/v1/credits/buy']) {
      expect((await call(app, a.token).get(path)).status).toBe(404);
      expect((await call(app, a.token).post(path, { credits: 10 })).status).toBe(404);
    }
    expect((await call(app, a.token).post('/v1/credits', { credits: 10 })).status).toBe(404);
    const docs = JSON.stringify((await request(app).get('/docs/openapi.json')).body);
    expect(docs).not.toMatch(/credits\/(packs|buy|purchase)/);
    // No price on any credits schema (plans have prices; credits are never sold).
    const s = (await request(app).get('/docs/openapi.json')).body.components.schemas;
    for (const name of ['CreditWallet', 'CreditLedgerItem', 'AdminCredits']) {
      expect(s[name], `${name} schema missing`).toBeDefined();
      expect(JSON.stringify(s[name])).not.toContain('pricePaise');
    }
    expect(paymentProvider('log')).toEqual({ name: 'none', available: false });
    expect(paymentProvider('razorpay')).toEqual({ name: 'none', available: false });
  });

  it('who may read: verified advocates only', async () => {
    const pending = await responder(app, null, { status: 'pending' });
    const client = await person(app, 'client');
    for (const path of ['/v1/credits', '/v1/credits/ledger']) {
      expect((await request(app).get(path)).status).toBe(401);
      expect((await call(app, client.token).get(path)).status).toBe(403);
      const r = await call(app, pending.token).get(path);
      expect([r.status, r.body.error.code]).toEqual([403, 'ADVOCATE_NOT_VERIFIED']);
    }
  });

  it('super admin: adds, takes away, never below zero, once per key, audited', async () => {
    const a = await verified();
    const admin = await signedInAdmin(app, ['super']);
    const path = `/v1/admin/advocates/${a.id}/credits`;
    const post = (body: object, key = randomUUID()) =>
      request(app).post(path).set(bearer(admin.accessToken)).set('Idempotency-Key', key).send(body);
    const key = randomUUID();
    const added = await post({ delta: 7, reason: 'Goodwill' }, key);
    expect(added.body).toMatchObject({
      balance: 7,
      items: [{ kind: 'admin_adjust', delta: 7, note: 'Goodwill' }],
    });
    expect((await post({ delta: 7, reason: 'Goodwill' }, key)).body.balance).toBe(7);
    // also when the stored answer of the key is gone
    await db.deleteFrom('idempotency_keys').execute();
    expect((await post({ delta: 7, reason: 'Goodwill' }, key)).body.balance).toBe(7);
    const tooMuch = await post({ delta: -8, reason: 'Correction' });
    expect([tooMuch.status, tooMuch.body.error.code]).toEqual([409, 'CREDITS_INSUFFICIENT']);
    expect((await post({ delta: -7, reason: 'Correction' })).body.balance).toBe(0);
    const view = await request(app).get(path).set(bearer(admin.accessToken));
    expect(view.body.items).toHaveLength(2);

    // the advocate never sees the note
    const own = await call(app, a.token).get('/v1/credits/ledger');
    expect(JSON.stringify(own.body)).not.toContain('Goodwill');
    const audits = await db
      .selectFrom('audit_logs')
      .select(['action', 'meta'])
      .where('action', 'like', 'credits.%')
      .orderBy('created_at')
      .execute();
    expect(audits.map((r) => r.action)).toEqual([
      'credits.adjust',
      'credits.adjust',
      'credits.view',
    ]);
    expect(audits[0]!.meta).toMatchObject({ delta: 7, balance: 7, reason: 'Goodwill' });
  });

  it('super admin route: validation, missing key, unknown advocate, other roles', async () => {
    const a = await verified();
    const client = await person(app, 'client');
    const admin = await signedInAdmin(app, ['super']);
    const post = (
      id: string,
      body: object,
      token = admin.accessToken,
      key: string | null = 'k1',
    ) => {
      const r = request(app).post(`/v1/admin/advocates/${id}/credits`).set(bearer(token));
      return (key ? r.set('Idempotency-Key', key) : r).send(body);
    };
    const ok = { delta: 1, reason: 'Test' };
    for (const body of [
      { delta: 0, reason: 'x' },
      { delta: 1.5, reason: 'x' },
      { delta: 501, reason: 'x' },
      { delta: 1, reason: ' ' },
      { delta: 1 },
      { ...ok, price: 1 },
    ]) {
      expect((await post(a.id, body)).status).toBe(400);
    }
    const noKey = await post(a.id, ok, admin.accessToken, null);
    expect(noKey.body.error.details.fields[0].path).toBe('Idempotency-Key');
    expect((await post(randomUUID(), ok)).status).toBe(404);
    expect((await post(client.id, ok)).status).toBe(404);
    for (const roles of [['moderator'], ['verifier']] as const) {
      const other = await signedInAdmin(app, [...roles]);
      expect((await post(a.id, ok, other.accessToken)).status).toBe(403);
      const view = await request(app)
        .get(`/v1/admin/advocates/${a.id}/credits`)
        .set(bearer(other.accessToken));
      expect(view.status).toBe(403);
    }
    expect((await post(a.id, ok, a.token)).status).toBe(401);
    expect(await ledger(a.id)).toEqual([]);
  });
});
