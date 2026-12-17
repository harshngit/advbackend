import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { bearer, setAdvocateStatus } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { person } from '../../../tests/helpers/people.js';
import { putBytes } from '../../../tests/helpers/storage.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { CLIENT_KEYS } from './client.schemas.js';

/** Module 15c: client case views + link / unlink / leave. Privacy-critical: whitelists. */
const app = createApp();

beforeEach(async () => {
  await resetState();
});

const api = (token: string) => ({
  get: (path: string) => request(app).get(path).set(bearer(token)),
  post: (path: string, body?: object) =>
    request(app)
      .post(path)
      .set(bearer(token))
      .send(body ?? {}),
  patch: (path: string, body: object) => request(app).patch(path).set(bearer(token)).send(body),
  del: (path: string) => request(app).delete(path).set(bearer(token)),
});
type Api = ReturnType<typeof api>;

async function client(name = 'Rahul Client') {
  const p = await person(app, 'client', name);
  return { id: p.id, api: api(p.token) };
}
async function advocate(name = 'Adv Sneha') {
  const p = await person(app, 'advocate', name);
  await setAdvocateStatus(p.id, 'verified');
  return { id: p.id, api: api(p.token), token: p.token };
}
type Adv = Awaited<ReturnType<typeof advocate>>;

const inDays = (d: number) => new Date(Date.now() + d * 24 * 3600_000).toISOString();
const ID = '0193c4a2-1111-7000-8000-000000000001';

/** The client's request, accepted by the advocate; returns the request + its lead. */
async function acceptedRequest(a: { id: string; api: Api }, c: { id: string; api: Api }) {
  const r = await c.api.post('/v1/consultations', {
    advocateId: a.id,
    matterType: 'property',
    description: 'Builder delayed possession of my flat.',
    preferredMode: 'call',
  });
  if (r.status !== 201) throw new Error(`request ${r.status}`);
  await a.api.post(`/v1/consultations/${r.body.id}/accept`, {});
  const lead = await db
    .selectFrom('leads')
    .select('id')
    .where('consultation_request_id', '=', r.body.id)
    .executeTakeFirstOrThrow();
  return { consultationId: r.body.id as string, leadId: lead.id };
}

/** A converted client_app lead → a case linked to (and shared with) the client. */
async function linkedCase() {
  const a = await advocate();
  const c = await client();
  const { consultationId, leadId } = await acceptedRequest(a, c);
  const conv = await a.api.post(`/v1/leads/${leadId}/convert`, { title: 'Rahul v. Builder' });
  if (conv.status !== 201) throw new Error(`convert ${conv.status}: ${JSON.stringify(conv.body)}`);
  return { a, c, caseId: conv.body.caseId as string, consultationId, leadId, conv };
}

async function upload(token: string) {
  const bytes = Buffer.from(`doc-${Math.random()}`);
  const res = await request(app)
    .post('/v1/files/uploads')
    .set(bearer(token))
    .send({
      purpose: 'document',
      mime: 'application/pdf',
      sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  if (res.status !== 201) throw new Error(`uploads ${res.status}`);
  const put = await putBytes(app, res.body.uploadUrl, res.body.headers, bytes);
  if (!put.ok) throw new Error(`PUT ${put.status}`);
  await request(app).post(`/v1/files/${res.body.fileId}/complete`).set(bearer(token));
  return res.body.fileId as string;
}

/** Everything on one case: shared and private items side by side. */
async function fillCase(a: Adv, caseId: string) {
  await a.api.post(`/v1/cases/${caseId}/hearings`, {
    date: inDays(5).slice(0, 10),
    purpose: 'Evidence',
    courtroom: '12',
  });
  await a.api.post(`/v1/cases/${caseId}/notes`, { body: 'SECRET strategy note', internal: true });
  await a.api.post(`/v1/cases/${caseId}/notes`, { body: 'Bring your sale deed', internal: false });
  await a.api.post(`/v1/cases/${caseId}/fees`, {
    date: '2026-12-01',
    label: 'Retainer',
    amountPaise: 2500000,
    received: true,
  });
  const clientFile = await upload(a.token);
  const privateFile = await upload(a.token);
  const evidenceFile = await upload(a.token);
  const clientDoc = await a.api.post('/v1/documents', {
    fileId: clientFile,
    caseId,
    name: 'Plaint copy.pdf',
    access: 'client',
  });
  const privateDoc = await a.api.post('/v1/documents', {
    fileId: privateFile,
    caseId,
    name: 'PRIVATE research.pdf',
    access: 'private',
  });
  const evidenceDoc = await a.api.post('/v1/documents', {
    fileId: evidenceFile,
    caseId,
    name: 'EVIDENCE photo.pdf',
    access: 'evidence',
  });
  for (const d of [clientDoc, privateDoc, evidenceDoc]) {
    if (d.status !== 201) throw new Error(`document ${d.status}: ${JSON.stringify(d.body)}`);
  }
  return { clientFile, privateFile, evidenceFile, clientDocId: clientDoc.body.id as string };
}
const keys = (o: object) => Object.keys(o).sort();
const clientRoutes = (caseId: string) => [
  `/v1/client/cases/${caseId}`,
  `/v1/client/cases/${caseId}/documents`,
  `/v1/client/documents?caseId=${caseId}`,
];

async function expectHidden(c: { api: Api }, caseId: string) {
  for (const path of clientRoutes(caseId)) {
    const res = await c.api.get(path);
    expect(res.status, path).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  }
  expect((await c.api.get('/v1/client/cases')).body.items).toEqual([]);
  expect((await c.api.get('/v1/client/documents')).body.items).toEqual([]);
}

// --- linking on convert -------------------------------------------------------------------------
describe('linking on convert', () => {
  it('a client_app lead links exactly that client, shares the case, audits, pushes case.shared', async () => {
    const { a, c, caseId, consultationId, leadId, conv } = await linkedCase();
    expect(conv.body.clientLinked).toBe(true);
    const row = await db
      .selectFrom('cases')
      .select([
        'client_user_id',
        'shared_with_client',
        'fees_shared_with_client',
        'client_linked_at',
        'client_link_consultation_id',
        'client_phone',
      ])
      .where('id', '=', caseId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      client_user_id: c.id,
      shared_with_client: true,
      fees_shared_with_client: false,
      client_link_consultation_id: consultationId,
      client_phone: null,
    });
    expect(row.client_linked_at).not.toBeNull();
    const audit = await db
      .selectFrom('audit_logs')
      .select(['actor_id', 'action', 'target_id', 'meta'])
      .where('action', '=', 'case.client_link')
      .execute();
    expect(audit).toEqual([
      {
        actor_id: a.id,
        action: 'case.client_link',
        target_id: caseId,
        meta: { clientUserId: c.id, leadId, consultationId },
      },
    ]);
    const bell = await db
      .selectFrom('notifications')
      .select(['type', 'title', 'body', 'data', 'deep_link'])
      .where('user_id', '=', c.id)
      .where('type', '=', 'case.shared')
      .execute();
    expect(bell).toEqual([
      {
        type: 'case.shared',
        title: 'A case was shared with you',
        body: null,
        data: { caseId },
        deep_link: `advo360://client/cases/${caseId}`,
      },
    ]);
    expect(
      (await c.api.get('/v1/client/cases')).body.items.map((x: { id: string }) => x.id),
    ).toEqual([caseId]);
  });

  it('a manual (non client_app) lead never links anyone', async () => {
    const a = await advocate();
    const c = await client();
    const lead = await a.api.post('/v1/leads', {
      name: 'Rahul Client',
      phone: '9876543210',
      source: 'walk_in',
    });
    const conv = await a.api.post(`/v1/leads/${lead.body.id}/convert`, {});
    expect(conv.status).toBe(201);
    expect(conv.body.clientLinked).toBe(false);
    const row = await db
      .selectFrom('cases')
      .select(['client_user_id', 'client_linked_at', 'client_link_consultation_id'])
      .where('id', '=', conv.body.caseId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({
      client_user_id: null,
      client_linked_at: null,
      client_link_consultation_id: null,
    });
    expect(
      await db
        .selectFrom('audit_logs')
        .where('action', '=', 'case.client_link')
        .selectAll()
        .execute(),
    ).toEqual([]);
    expect((await c.api.get('/v1/client/cases')).body.items).toEqual([]);
  });

  it('no link when the request was never accepted, or the pair is blocked', async () => {
    const a = await advocate();
    const c = await client();
    const r = await c.api.post('/v1/consultations', {
      advocateId: a.id,
      matterType: 'civil',
      description: 'Need advice on a tenancy notice.',
      preferredMode: 'call',
    });
    const lead = await db
      .selectFrom('leads')
      .select('id')
      .where('consultation_request_id', '=', r.body.id)
      .executeTakeFirstOrThrow();
    const conv = await a.api.post(`/v1/leads/${lead.id}/convert`, {});
    expect(conv.body.clientLinked).toBe(false);

    const c2 = await client('Second Client');
    const { leadId } = await acceptedRequest(a, c2);
    await db.insertInto('blocks').values({ blocker_id: a.id, blocked_id: c2.id }).execute();
    const conv2 = await a.api.post(`/v1/leads/${leadId}/convert`, {});
    expect(conv2.body.clientLinked).toBe(false);
  });

  it('linkInvitedCases (link by phone) is not used anywhere', () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) {
          const text = readFileSync(p, 'utf8');
          if (/linkInvitedCases\s*\(/.test(text) && !p.endsWith(join('auth', 'auth.repo.ts'))) {
            hits.push(p);
          }
        }
      }
    };
    walk('src');
    expect(hits).toEqual([]);
  });
});

// --- whitelists ------------------------------------------------------------------------------------
describe('client view whitelists', () => {
  it('list, detail, notes, fees, documents: exact keys; private items never appear', async () => {
    const { a, c, caseId } = await linkedCase();
    const files = await fillCase(a, caseId);

    const list = await c.api.get('/v1/client/cases');
    expect(list.status).toBe(200);
    expect(keys(list.body)).toEqual(['items', 'nextCursor']);
    expect(keys(list.body.items[0])).toEqual(CLIENT_KEYS.case);
    expect(keys(list.body.items[0].advocate)).toEqual(['id', 'name', 'photoUrl']);

    const detail = await c.api.get(`/v1/client/cases/${caseId}`);
    expect(detail.status).toBe(200);
    expect(keys(detail.body)).toEqual(CLIENT_KEYS.detail);
    expect(detail.body.hearings).toHaveLength(1);
    expect(keys(detail.body.hearings[0])).toEqual(CLIENT_KEYS.hearing);
    expect(detail.body.notes).toHaveLength(1);
    expect(keys(detail.body.notes[0])).toEqual(CLIENT_KEYS.note);
    expect(detail.body.notes[0].body).toBe('Bring your sale deed');
    expect(detail.body.fees).toBeNull(); // fees not shared
    expect(detail.body.documentCount).toBe(1);

    // fees shared → visible, exact keys
    await a.api.patch(`/v1/cases/${caseId}`, { feesSharedWithClient: true });
    const withFees = await c.api.get(`/v1/client/cases/${caseId}`);
    expect(keys(withFees.body.fees)).toEqual(CLIENT_KEYS.fees);
    expect(keys(withFees.body.fees.items[0])).toEqual(['amountPaise', 'date', 'label', 'received']);
    expect(withFees.body.fees).toMatchObject({ totalPaise: 2500000, receivedPaise: 2500000 });

    const docs = await c.api.get(`/v1/client/cases/${caseId}/documents`);
    expect(docs.body.items).toHaveLength(1);
    expect(keys(docs.body.items[0])).toEqual(CLIENT_KEYS.document);
    expect(docs.body.items[0]).toMatchObject({ name: 'Plaint copy.pdf', fileId: files.clientFile });
    const all = await c.api.get('/v1/client/documents');
    expect(all.body.items.map((d: { fileId: string }) => d.fileId)).toEqual([files.clientFile]);

    // nothing private anywhere in any client response
    const everything = JSON.stringify([
      list.body,
      detail.body,
      withFees.body,
      docs.body,
      all.body,
      (await c.api.get('/v1/client/home')).body,
    ]);
    for (const secret of [
      'SECRET strategy note',
      'Enquiry (from lead)',
      'Builder delayed possession',
      'PRIVATE research',
      'EVIDENCE photo',
      files.privateFile,
      files.evidenceFile,
      'sharedWithClient',
      'feesSharedWithClient',
      'clientPhone',
      'client_phone',
      'leadId',
      'internal',
    ]) {
      expect(everything, secret).not.toContain(secret);
    }

    // file URLs: the client document works, private / evidence → 404
    expect((await c.api.get(`/v1/files/${files.clientFile}/url`)).status).toBe(200);
    expect((await c.api.get(`/v1/files/${files.privateFile}/url`)).status).toBe(404);
    expect((await c.api.get(`/v1/files/${files.evidenceFile}/url`)).status).toBe(404);
  });

  it('home: next hearing, my advocate, shared documents, open requests', async () => {
    const { a, c, caseId, consultationId } = await linkedCase();
    const files = await fillCase(a, caseId);
    const { chatThreadId } = (await c.api.get(`/v1/consultations/${consultationId}`)).body;
    expect(chatThreadId).not.toBeNull();
    const res = await c.api.get('/v1/client/home');
    expect(res.status).toBe(200);
    expect(keys(res.body)).toEqual(['advocates', 'nextHearing', 'openRequests', 'sharedDocuments']);
    expect(res.body.nextHearing).toMatchObject({ caseId, purpose: 'Evidence', reachBy: null });
    expect(res.body.advocates).toEqual([
      { id: a.id, name: 'Adv Sneha', photoUrl: null, chatThreadId },
    ]);
    expect(res.body.sharedDocuments.count).toBe(1);
    expect(res.body.sharedDocuments.latest[0].fileId).toBe(files.clientFile);
    expect(res.body.openRequests).toBe(0);
  });
});

// --- access ---------------------------------------------------------------------------------------
describe('access', () => {
  it('401 without a token; 403 for an advocate', async () => {
    for (const path of [
      '/v1/client/home',
      '/v1/client/cases',
      `/v1/client/cases/${ID}`,
      '/v1/client/documents',
    ]) {
      expect((await request(app).get(path)).status).toBe(401);
    }
    expect((await request(app).delete(`/v1/client/cases/${ID}/link`)).status).toBe(401);
    const a = await advocate();
    expect((await a.api.get('/v1/client/cases')).status).toBe(403);
    expect((await a.api.del(`/v1/client/cases/${ID}/link`)).status).toBe(403);
  });

  it("client B can't see client A's case: 404 on every route, leave too", async () => {
    const { caseId } = await linkedCase();
    const b = await client('Other Client');
    await expectHidden(b, caseId);
    expect((await b.api.del(`/v1/client/cases/${caseId}/link`)).status).toBe(404);
  });

  it('validation: bad id → 400, bad query → 400', async () => {
    const c = await client();
    expect((await c.api.get('/v1/client/cases/nope')).status).toBe(400);
    expect((await c.api.get('/v1/client/cases?status=open')).status).toBe(400);
    expect((await c.api.get('/v1/client/documents?caseId=x')).status).toBe(400);
  });

  it('un-share → 404 at once (link kept); share again → visible; push on re-share', async () => {
    const { a, c, caseId } = await linkedCase();
    const off = await a.api.patch(`/v1/cases/${caseId}`, { sharedWithClient: false });
    expect(off.status).toBe(200);
    await expectHidden(c, caseId);
    const row = await db
      .selectFrom('cases')
      .select('client_user_id')
      .where('id', '=', caseId)
      .executeTakeFirstOrThrow();
    expect(row.client_user_id).toBe(c.id);
    await a.api.patch(`/v1/cases/${caseId}`, { sharedWithClient: true });
    expect((await c.api.get(`/v1/client/cases/${caseId}`)).status).toBe(200);
    const shared = await db
      .selectFrom('notifications')
      .select('dedupe_key')
      .where('user_id', '=', c.id)
      .where('type', '=', 'case.shared')
      .execute();
    expect(shared).toHaveLength(2);
    const audits = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('target_id', '=', caseId)
      .where('action', '=', 'case.share_change')
      .execute();
    expect(audits).toHaveLength(2);
  });

  it('advocate unlink → 404 at once, audited; second unlink → 404', async () => {
    const { a, c, caseId } = await linkedCase();
    const res = await a.api.del(`/v1/cases/${caseId}/client-link`);
    expect(res.status).toBe(204);
    await expectHidden(c, caseId);
    expect((await a.api.del(`/v1/cases/${caseId}/client-link`)).status).toBe(404);
    const audit = await db
      .selectFrom('audit_logs')
      .select(['actor_id', 'meta'])
      .where('action', '=', 'case.client_unlink')
      .executeTakeFirstOrThrow();
    expect(audit).toEqual({ actor_id: a.id, meta: { clientUserId: c.id } });
    // another advocate can't unlink it
    const b = await advocate('Other Adv');
    expect((await b.api.del(`/v1/cases/${caseId}/client-link`)).status).toBe(404);
    // the advocate still owns the case
    expect((await a.api.get(`/v1/cases/${caseId}`)).status).toBe(200);
  });

  it('client leaves → 404 at once, audited; advocate keeps the case', async () => {
    const { a, c, caseId } = await linkedCase();
    expect((await c.api.del(`/v1/client/cases/${caseId}/link`)).status).toBe(204);
    await expectHidden(c, caseId);
    expect((await c.api.del(`/v1/client/cases/${caseId}/link`)).status).toBe(404);
    expect((await a.api.get(`/v1/cases/${caseId}`)).status).toBe(200);
    const audit = await db
      .selectFrom('audit_logs')
      .select(['actor_id', 'target_id'])
      .where('action', '=', 'case.client_leave')
      .executeTakeFirstOrThrow();
    expect(audit).toEqual({ actor_id: c.id, target_id: caseId });
  });

  it('deleted case → 404; restored → visible again', async () => {
    const { a, c, caseId } = await linkedCase();
    await a.api.del(`/v1/cases/${caseId}`);
    await expectHidden(c, caseId);
    await a.api.post(`/v1/cases/${caseId}/restore`);
    expect((await c.api.get(`/v1/client/cases/${caseId}`)).status).toBe(200);
  });

  it('blocked either way → 404 (link kept); unblocked → visible', async () => {
    const { a, c, caseId } = await linkedCase();
    const files = await fillCase(a, caseId);
    await db.insertInto('blocks').values({ blocker_id: c.id, blocked_id: a.id }).execute();
    await expectHidden(c, caseId);
    expect((await c.api.get(`/v1/files/${files.clientFile}/url`)).status).toBe(404);
    await db.deleteFrom('blocks').execute();
    await db.insertInto('blocks').values({ blocker_id: a.id, blocked_id: c.id }).execute();
    await expectHidden(c, caseId);
    await db.deleteFrom('blocks').execute();
    expect((await c.api.get(`/v1/client/cases/${caseId}`)).status).toBe(200);
  });

  it('a client document turned private → gone from the list and its URL → 404', async () => {
    const { a, c, caseId } = await linkedCase();
    const files = await fillCase(a, caseId);
    await a.api.patch(`/v1/documents/${files.clientDocId}`, { access: 'private' });
    expect((await c.api.get(`/v1/client/cases/${caseId}/documents`)).body.items).toEqual([]);
    expect((await c.api.get(`/v1/files/${files.clientFile}/url`)).status).toBe(404);
  });
});
