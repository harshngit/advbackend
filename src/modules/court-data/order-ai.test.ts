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
import { setCourtFlagsForTests } from './flags.js';
import { db } from '../../db/kysely.js';
import { aiTiming, processOrderAi } from './order-ai.js';

const app = createApp();
const CNR = 'DLND020047882015';
let court: ReturnType<typeof mockCourt>;
const ANALYSIS = {
  foundational_metadata: {
    core_case_identifiers: { judge_names: ['Valmiki J. Mehta'], order_date: '2017-10-10' },
    procedural_details_from_order: {
      order_nature: 'Substantive',
      disposition_outcome_if_disposed: 'Allowed',
      specific_directions_given_by_court: ['Appeal allowed'],
    },
  },
  intelligent_insights_analytics: {
    order_significance_and_impact_assessment: {
      ai_generated_executive_summary: 'The court allowed the appeal.',
      plain_language_summary_for_litigants_outcome_focused: 'You won.',
    },
  },
  deep_legal_substance_context: {
    core_legal_content_analysis: {
      statutes_cited_and_applied: [
        { act_name: 'Indian Contract Act, 1872', section_article_rule: 'Section 230' },
      ],
    },
  },
};

beforeEach(async () => {
  await resetState();
  setCourtFlagsForTests({ orderAi: true });
  aiTiming.retryAfterMs = 0;
  await setFreePlan({ linkedCourtCasesMax: 5, orderAiSummariesPerMonth: 5 });
  court = mockCourt();
});
afterAll(() => {
  setCourtFlagsForTests({ orderAi: false });
  offCourt();
});

async function linked(name = 'Adv AI') {
  const a = await person(app, 'advocate', name);
  await setAdvocateStatus(a.id, 'verified');
  const l = await request(app).post('/v1/court-cases/link').set(bearer(a.token)).send({ cnr: CNR });
  const list = await request(app)
    .get(`/v1/cases/${l.body.caseId}/court-orders`)
    .set(bearer(a.token));
  return { ...a, orderId: list.body.items[0].id as string };
}
const ask = (t: string, id: string) =>
  request(app).post(`/v1/court/orders/${id}/ai-summary`).set(bearer(t));
const aiCalls = () => court.count(/order-ai\//);

describe('17-8 AI order summary', () => {
  it('queued → 524 not charged, retried; aiAnalysis null not charged; ready → stored, push, label', async () => {
    await insertDelhiCourt();
    const a = await linked();
    const b = await linked('Second');
    let n = 0;
    court.on((req) => {
      if (!/order-ai\//.test(req.path)) return undefined;
      n += 1;
      if (n === 1) return fail(524, 'GATEWAY_TIMEOUT');
      if (n === 2) return ok({ cnr: CNR, aiAnalysis: null });
      return ok({ cnr: CNR, extractedText: '...', aiAnalysis: ANALYSIS });
    });
    const q = await ask(a.token, a.orderId);
    expect(q.status).toBe(202);
    expect(q.body).toMatchObject({
      status: 'pending',
      label: 'AI summary — may contain mistakes, read the order',
    });
    expect((await ask(b.token, b.orderId)).status).toBe(202);
    expect(aiCalls()).toBe(0); // the job calls, not the tap
    expect(await processOrderAi()).toEqual({ tried: 1, ready: 0 });
    expect(await processOrderAi()).toEqual({ tried: 1, ready: 0 });
    expect(await processOrderAi()).toEqual({ tried: 1, ready: 1 });
    const rows = await db
      .selectFrom('court_api_calls')
      .select(['charged', 'price_paise'])
      .where('endpoint', '=', 'order.ai')
      .orderBy('created_at')
      .execute();
    expect(rows.map((r) => r.charged)).toEqual([false, false, true]);
    expect(Number(rows[2]!.price_paise)).toBe(750);
    const pushes = await db
      .selectFrom('notifications')
      .select('user_id')
      .where('type', '=', 'court.order_ai_ready')
      .execute();
    expect(pushes.map((p) => p.user_id).sort()).toEqual([a.id, b.id].sort());

    const got = await request(app)
      .get(`/v1/court/orders/${b.orderId}/ai-summary`)
      .set(bearer(b.token));
    expect(got.body).toMatchObject({
      status: 'ready',
      summary: {
        executiveSummary: 'The court allowed the appeal.',
        outcome: 'Allowed',
        judges: ['Valmiki J. Mehta'],
        statutes: [{ act: 'Indian Contract Act, 1872', section: 'Section 230' }],
      },
    });
    expect((await ask(b.token, b.orderId)).status).toBe(200); // ready: free
    expect(aiCalls()).toBe(3);
  });

  it('flag off → 422 (and the gate refuses order-ai); plan limit 402; access', async () => {
    await insertDelhiCourt();
    const a = await linked();
    setCourtFlagsForTests({ orderAi: false });
    const off = await ask(a.token, a.orderId);
    expect(off.status).toBe(422);
    expect(off.body.error.code).toBe('COURT_DATA_NOT_ENABLED');
    expect(await processOrderAi()).toEqual({ tried: 0, ready: 0 });
    setCourtFlagsForTests({ orderAi: true });
    await db
      .updateTable('plans')
      .set({
        entitlements: JSON.stringify({
          linkedCourtCasesMax: 5,
          orderAiSummariesPerMonth: 0,
        }) as never,
      })
      .execute();
    const over = await ask(a.token, a.orderId);
    expect(over.status).toBe(402);
    const other = await person(app, 'advocate', 'Other');
    await setAdvocateStatus(other.id, 'verified');
    expect((await ask(other.token, a.orderId)).status).toBe(404);
    const client = await person(app, 'client', 'Client AI');
    expect((await ask(client.token, a.orderId)).status).toBe(403);
    expect((await request(app).post(`/v1/court/orders/${a.orderId}/ai-summary`)).status).toBe(401);
    expect((await ask(a.token, 'nope')).status).toBe(400);
    expect(aiCalls()).toBe(0);
  });

  it('gives up after the attempt limit (failed), can be asked again', async () => {
    await insertDelhiCourt();
    const a = await linked();
    court.on((req) => (/order-ai\//.test(req.path) ? fail(524) : undefined));
    await ask(a.token, a.orderId);
    for (let i = 0; i < aiTiming.maxAttempts; i += 1) await processOrderAi();
    const got = await request(app)
      .get(`/v1/court/orders/${a.orderId}/ai-summary`)
      .set(bearer(a.token));
    expect(got.body.status).toBe('failed');
    expect((await ask(a.token, a.orderId)).body.status).toBe('pending');
  });
});
