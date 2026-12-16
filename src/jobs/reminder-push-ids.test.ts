import { sql } from 'kysely';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bearer, setAdvocateStatus } from '../../tests/helpers/auth.js';
import { resetState } from '../../tests/helpers/db.js';
import { person } from '../../tests/helpers/people.js';
import { createApp } from '../app.js';
import { db } from '../db/kysely.js';
import { addCalendarDays, todayIst } from '../lib/istDate.js';
import { setPushProviderForTests } from '../lib/providers/index.js';
import type { PushMessage } from '../lib/providers/types.js';
import { runRemindersTick } from './reminders.job.js';

/**
 * A reminder push carries the id the app opens on tap: lead.follow_up → leadId (Module 12),
 * note.reminder → noteId (Module 13), hearing reminders → caseId + hearingId (Module 7).
 */

const app = createApp();
const pushes: PushMessage[] = [];

beforeEach(async () => {
  await resetState();
  pushes.length = 0;
  setPushProviderForTests({
    name: 'log',
    async send(m) {
      pushes.push(m);
      return { ok: true, messageId: `fake-${pushes.length}` };
    },
  });
});
afterEach(() => setPushProviderForTests(null));

async function verifiedAdvocate() {
  const p = await person(app, 'advocate', 'Asha Kulkarni');
  await setAdvocateStatus(p.id, 'verified');
  const h = bearer(p.token);
  return {
    id: p.id,
    post: (path: string, body: object) => request(app).post(path).set(h).send(body),
  };
}

/** Makes every pending reminder due now and runs the runner once. */
async function fireAll() {
  const pending = await db
    .selectFrom('reminders')
    .select('id')
    .where('status', '=', 'pending')
    .execute();
  // A distinct time each (fire_at is unique per source), all within the last few minutes.
  for (const [i, r] of pending.entries()) {
    await db
      .updateTable('reminders')
      .set({ fire_at: sql<Date>`now() - make_interval(secs => ${60 + i})` })
      .where('id', '=', r.id)
      .execute();
  }
  await runRemindersTick();
}

const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

describe('reminder push data carries the id to open', () => {
  it('lead.follow_up → leadId (tap opens the lead)', async () => {
    const a = await verifiedAdvocate();
    const lead = await a.post('/v1/leads', { name: 'Ramesh Patil', source: 'walk_in' });
    expect(lead.status).toBe(201);
    expect((await a.post(`/v1/leads/${lead.body.id}/reminder`, { at: inMinutes(30) })).status).toBe(
      200,
    );
    await fireAll();

    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.data).toMatchObject({ type: 'lead.follow_up', leadId: lead.body.id });
    expect(pushes[0]!.data.deepLink).toBe(`advo360://leads/${lead.body.id}`);
    expect(JSON.stringify(pushes[0])).not.toContain('Ramesh');
  });

  it('note.reminder → noteId', async () => {
    const a = await verifiedAdvocate();
    const note = await a.post('/v1/notes', { title: 'Call the client' });
    await a.post(`/v1/notes/${note.body.id}/reminder`, { at: inMinutes(30) });
    await fireAll();

    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.data).toMatchObject({ type: 'note.reminder', noteId: note.body.id });
    expect(pushes[0]!.data.deepLink).toBe(`advo360://notes/${note.body.id}`);
  });

  it('hearing reminders → caseId + hearingId', async () => {
    const a = await verifiedAdvocate();
    const c = await a.post('/v1/cases', { title: 'Deshpande v. Kale', type: 'civil' });
    const h = await a.post(`/v1/cases/${c.body.id}/hearings`, {
      date: addCalendarDays(todayIst(), 2),
    });
    expect(h.status).toBe(201);
    await fireAll();

    expect(pushes.length).toBeGreaterThan(0);
    for (const p of pushes) {
      expect(p.data).toMatchObject({ caseId: c.body.id, hearingId: h.body.id });
    }
  });

  it('a plain diary reminder has no leadId or noteId', async () => {
    const a = await verifiedAdvocate();
    const ev = await a.post('/v1/diary/events', {
      kind: 'reminder',
      title: 'File vakalatnama',
      startsAt: inMinutes(30),
      remindBeforeMin: [0],
    });
    expect(ev.status).toBe(201);
    await fireAll();
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.data).toMatchObject({ type: 'diary.reminder', eventId: ev.body.id });
    expect(pushes[0]!.data).not.toHaveProperty('leadId');
    expect(pushes[0]!.data).not.toHaveProperty('noteId');
  });
});
