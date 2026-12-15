import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { sql } from 'kysely';
import pg from 'pg';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { bearer, signUpWithGoogle } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { TEST_DATABASE_URL } from '../../../tests/test-env.js';
import { createApp } from '../../app.js';
import { HEARING_REMINDERS } from '../../config/reminders.js';
import { db } from '../../db/kysely.js';
import { addCalendarDays, istDateTimeToUtc, todayIst } from '../../lib/istDate.js';
import { cancelReminders, listPending, setReminders } from './reminders.service.js';
import { hearingReminderTimes, syncHearingReminders } from './reminders.sync.js';

const app = createApp();
const MIGRATION = path.resolve('db/migrations/008_reminders.sql');

beforeEach(async () => {
  await resetState();
});

const shift = (days: number) => addCalendarDays(todayIst(), days);

async function advocate() {
  const r = await signUpWithGoogle(app, { role: 'advocate' });
  const token = r.accessToken as string;
  return {
    id: r.user.id as string,
    post: (p: string, body: object) => request(app).post(p).set(bearer(token)).send(body),
    patch: (p: string, body: object) => request(app).patch(p).set(bearer(token)).send(body),
    del: (p: string) => request(app).delete(p).set(bearer(token)),
  };
}
type Adv = Awaited<ReturnType<typeof advocate>>;

async function newCase(a: Adv) {
  const res = await a.post('/v1/cases', { title: 'Kale v. Joshi', type: 'civil' });
  expect(res.status).toBe(201);
  return res.body.id as string;
}
async function addHearing(a: Adv, caseId: string, date: string) {
  const res = await a.post(`/v1/cases/${caseId}/hearings`, { date });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

const times = async (sourceId: string) =>
  (await listPending(db, 'hearing', sourceId)).map((r) => new Date(r.fire_at).toISOString());
const expected = (date: string) => [
  istDateTimeToUtc(addCalendarDays(date, -1), '19:00').toISOString(),
  istDateTimeToUtc(date, '08:00').toISOString(),
];
const statuses = async (sourceId: string) =>
  (
    await db
      .selectFrom('reminders')
      .select('status')
      .where('source_id', '=', sourceId)
      .orderBy('fire_at')
      .execute()
  ).map((r) => r.status);

describe('setReminders / cancelReminders', () => {
  it('replaces pending rows, drops past times, never re-sends a sent one, revives cancelled', async () => {
    const a = await advocate();
    const src = '0193c4a2-2222-7000-8000-000000000001';
    const now0 = Date.now();
    const t = (h: number) => new Date(now0 + h * 3_600_000);
    const base = {
      userId: a.id,
      sourceType: 'note' as const,
      sourceId: src,
      type: 'note.reminder' as const,
    };

    await setReminders(db, {
      ...base,
      reminders: [{ fireAt: t(1) }, { fireAt: t(2) }, { fireAt: t(-1) }, { fireAt: t(1) }],
    });
    expect(await listPending(db, 'note', src)).toHaveLength(2);

    await setReminders(db, {
      ...base,
      reminders: [{ fireAt: t(2) }, { fireAt: t(3), data: { x: 1 } }],
    });
    const rows = await listPending(db, 'note', src);
    expect(rows.map((r) => new Date(r.fire_at).getTime())).toEqual([
      t(2).getTime(),
      t(3).getTime(),
    ]);
    expect(rows[1]!.data).toEqual({ x: 1 });

    // A sent row at the same time stays sent.
    await db
      .updateTable('reminders')
      .set({ status: 'sent' })
      .where('source_id', '=', src)
      .where('fire_at', '=', t(2))
      .execute();
    await setReminders(db, { ...base, reminders: [{ fireAt: t(2) }, { fireAt: t(3) }] });
    expect(await statuses(src)).toEqual(['sent', 'pending']);

    await cancelReminders(db, 'note', src);
    expect(await statuses(src)).toEqual(['sent', 'cancelled']);
    await setReminders(db, { ...base, reminders: [{ fireAt: t(3) }] });
    expect(await statuses(src)).toEqual(['sent', 'pending']);

    await setReminders(db, { ...base, reminders: [] });
    expect(await statuses(src)).toEqual(['sent']);
  });

  it('`now` decides what is past: a hearing tomorrow added at 20:00 IST gets only the morning one', async () => {
    const a = await advocate();
    const src = '0193c4a2-2222-7000-8000-000000000002';
    const tomorrow = shift(1);
    await setReminders(db, {
      userId: a.id,
      sourceType: 'hearing',
      sourceId: src,
      type: 'hearing.reminder',
      reminders: hearingReminderTimes(tomorrow).map((r) => ({ fireAt: r.fireAt })),
      now: istDateTimeToUtc(todayIst(), '20:00'),
    });
    expect(await times(src)).toEqual([istDateTimeToUtc(tomorrow, '08:00').toISOString()]);
  });
});

describe('hearing reminders (case hooks)', () => {
  it('19:00 IST the evening before + 08:00 IST on the day; date moves; past → none; delete cancels', async () => {
    const a = await advocate();
    const caseId = await newCase(a);
    const h = await addHearing(a, caseId, shift(5));
    expect(await times(h)).toEqual(expected(shift(5)));
    const row = await db
      .selectFrom('reminders')
      .selectAll()
      .where('source_id', '=', h)
      .orderBy('fire_at')
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ user_id: a.id, type: 'hearing.reminder', source_type: 'hearing' });
    expect(row.data).toMatchObject({
      caseId,
      hearingId: h,
      date: shift(5),
      slot: 'evening_before',
    });

    await a.patch(`/v1/cases/${caseId}/hearings/${h}`, { date: shift(8) });
    expect(await times(h)).toEqual(expected(shift(8)));

    const past = await addHearing(a, caseId, shift(-2));
    expect(await times(past)).toEqual([]);

    await a.del(`/v1/cases/${caseId}/hearings/${h}`);
    expect(await times(h)).toEqual([]);
  });

  it('outcome recorded → cancelled; outcome cleared → set again', async () => {
    const a = await advocate();
    const caseId = await newCase(a);
    const h = await addHearing(a, caseId, shift(3));
    await db.updateTable('hearings').set({ outcome: 'Settled' }).where('id', '=', h).execute();
    await syncHearingReminders(db, h);
    expect(await times(h)).toEqual([]);
    await db.updateTable('hearings').set({ outcome: null }).where('id', '=', h).execute();
    await syncHearingReminders(db, h);
    expect(await times(h)).toEqual(expected(shift(3)));
  });

  it('case delete cancels hearings + linked events; restore sets them again; dispose only hearings', async () => {
    const a = await advocate();
    const caseId = await newCase(a);
    const h = await addHearing(a, caseId, shift(4));
    const ev = await a.post('/v1/diary/events', {
      kind: 'reminder',
      title: 'Prepare',
      startsAt: `${shift(3)}T05:00:00Z`,
      caseId,
    });
    expect(ev.status).toBe(201);
    const evPending = async () => (await listPending(db, 'diary_event', ev.body.id)).length;
    expect(await evPending()).toBe(1);

    await a.del(`/v1/cases/${caseId}`);
    expect(await times(h)).toEqual([]);
    expect(await evPending()).toBe(0);

    await a.post(`/v1/cases/${caseId}/restore`, {});
    expect(await times(h)).toEqual(expected(shift(4)));
    expect(await evPending()).toBe(1);

    await a.patch(`/v1/cases/${caseId}`, { disposed: true });
    expect(await times(h)).toEqual([]);
    expect(await evPending()).toBe(1);

    await a.patch(`/v1/cases/${caseId}`, { disposed: false });
    expect(await times(h)).toEqual(expected(shift(4)));
  });
});

describe('migration 008', () => {
  it('uses the same reminder times as the config', async () => {
    const text = await readFile(MIGRATION, 'utf8');
    for (const r of HEARING_REMINDERS) {
      expect(text).toContain(`'${r.slot}'`);
      expect(text).toContain(`time '${r.timeIst}'`);
    }
    expect(text).toContain("(h.date - 1)::timestamp + time '19:00'");
    expect(text).toContain("(h.date::timestamp       + time '08:00'");
  });

  it('backfills existing future hearings; running it twice adds nothing', async () => {
    const a = await advocate();
    const live = await newCase(a);
    const disposed = await newCase(a);
    const deleted = await newCase(a);
    // Rows written straight into the DB, as they existed before Module 7 (no reminders).
    const ins = (caseId: string, date: string, outcome: string | null = null) =>
      db
        .insertInto('hearings')
        .values({ case_id: caseId, date, outcome })
        .returning('id')
        .executeTakeFirstOrThrow()
        .then((r) => r.id);
    const future = await ins(live, shift(6));
    const withOutcome = await ins(live, shift(-1), 'Done');
    const past = await ins(live, shift(-4));
    const onDisposed = await ins(disposed, shift(6));
    const onDeleted = await ins(deleted, shift(6));
    await db.updateTable('cases').set({ disposed: true }).where('id', '=', disposed).execute();
    await db
      .updateTable('cases')
      .set({ deleted_at: new Date() })
      .where('id', '=', deleted)
      .execute();
    await db.deleteFrom('reminders').execute();

    const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    try {
      const text = await readFile(MIGRATION, 'utf8');
      await client.query(text);
      const count = async () =>
        Number(
          (await sql<{ n: string }>`select count(*) as n from reminders`.execute(db)).rows[0]!.n,
        );
      expect(await count()).toBe(2);
      expect(await times(future)).toEqual(expected(shift(6)));
      for (const id of [withOutcome, past, onDisposed, onDeleted])
        expect(await times(id)).toEqual([]);
      const first = await db
        .selectFrom('reminders')
        .select(['id', 'data'])
        .orderBy('fire_at')
        .execute();
      expect(first[0]!.data).toMatchObject({
        hearingId: future,
        caseId: live,
        date: shift(6),
        slot: 'evening_before',
      });

      await client.query(text); // second run: no duplicates, no errors
      expect(await count()).toBe(2);
      // The app's own sync then finds the same rows (no extra ones).
      await syncHearingReminders(db, future);
      expect(await count()).toBe(2);
    } finally {
      await client.end();
    }
  });
});
