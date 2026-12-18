import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { sql } from 'kysely';
import pg from 'pg';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestAdmin, signedInAdmin } from '../../../tests/helpers/admin.js';
import { submittedEnrolment } from '../../../tests/helpers/enrolment.js';
import {
  bearer,
  signInWithGoogle,
  signUpWithGoogle,
  testDevice,
} from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { TEST_DATABASE_URL } from '../../../tests/test-env.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { isDue, latestSlot, PERIODIC_JOBS } from '../../jobs/jobs.js';
import { periodicTick, remindersTick, runPeriodicJob } from '../../jobs/runner.js';
import { runRemindersTick } from '../../jobs/reminders.job.js';
import { redis } from '../../lib/redis.js';
import { resolveProviders, setPushProviderForTests } from '../../lib/providers/index.js';
import { createFcmProvider } from '../../lib/providers/push-fcm.js';
import type { PushMessage, PushProvider, PushResult } from '../../lib/providers/types.js';
import { verificationNotifier } from '../enrolment/enrolment.notify.js';
import { deliverAdminEvent, notifyVerificationSubmitted } from './admin-notify.js';
import { runDeliveriesTick } from './deliveries.js';
import { NOTIFICATION_EVENTS } from './notify.catalog.js';
import { notify } from './notify.js';

const app = createApp();

/** Records every push; `next` decides the result of the next sends (default: success). */
function fakePush() {
  const sent: PushMessage[] = [];
  const results: PushResult[] = [];
  const provider: PushProvider = {
    name: 'log',
    async send(m) {
      sent.push(m);
      return results.shift() ?? { ok: true, messageId: `fake-${sent.length}` };
    },
  };
  return { sent, results, provider };
}

let push: ReturnType<typeof fakePush>;

beforeEach(async () => {
  await resetState();
  push = fakePush();
  setPushProviderForTests(push.provider);
});
afterEach(() => {
  setPushProviderForTests(null);
  vi.restoreAllMocks();
});

async function user(role: 'advocate' | 'client' = 'advocate', pushToken?: string) {
  const r = await signUpWithGoogle(app, {
    role,
    device: testDevice(
      pushToken === undefined
        ? { pushToken: `tok-${randomUUID()}` }
        : pushToken
          ? { pushToken }
          : {},
    ),
  });
  const token = r.accessToken as string;
  return {
    id: r.user.id as string,
    token,
    idToken: r.idToken,
    get: (p: string) => request(app).get(p).set(bearer(token)),
    post: (p: string, body: object) => request(app).post(p).set(bearer(token)).send(body),
    put: (p: string, body: object) => request(app).put(p).set(bearer(token)).send(body),
  };
}
type User = Awaited<ReturnType<typeof user>>;

/** A diary reminder event, its reminder made due now. */
async function dueDiaryReminder(u: User, title = 'Call Deshpande') {
  const startsAt = new Date(Date.now() + 10 * 60_000).toISOString();
  const res = await u.post('/v1/diary/events', {
    kind: 'reminder',
    title,
    startsAt,
    remindBeforeMin: [0],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const eventId = res.body.id as string;
  await db
    .updateTable('reminders')
    .set({ fire_at: sql`now() - interval '1 minute'` })
    .where('source_id', '=', eventId)
    .execute();
  const r = await db
    .selectFrom('reminders')
    .select('id')
    .where('source_id', '=', eventId)
    .executeTakeFirstOrThrow();
  return { eventId, reminderId: r.id };
}

const reminderRow = (id: string) =>
  db.selectFrom('reminders').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const notificationsOf = (userId: string) =>
  db.selectFrom('notifications').selectAll().where('user_id', '=', userId).execute();
const deliveriesOf = (userId: string) =>
  db.selectFrom('notification_deliveries').selectAll().where('user_id', '=', userId).execute();

// ---------------------------------------------------------------------------------------------
describe('reminder runner', () => {
  it('expires reminders more than 1 h overdue (nothing old is sent) and sends due ones', async () => {
    const a = await user();
    const { reminderId } = await dueDiaryReminder(a);
    const old = await db
      .insertInto('reminders')
      .values({
        user_id: a.id,
        source_type: 'diary_event',
        source_id: randomUUID(),
        type: 'diary.reminder',
        fire_at: sql`now() - interval '2 hours'`,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const report = await runRemindersTick();
    expect(report).toMatchObject({ expired: 1, claimed: 1, sent: 1 });
    expect((await reminderRow(old.id)).status).toBe('expired');
    expect((await reminderRow(reminderId)).status).toBe('sent');
    expect(push.sent).toHaveLength(1);
  });

  it('diary reminder → in-app row + push with GENERIC text and ids-only data', async () => {
    const a = await user();
    const { eventId, reminderId } = await dueDiaryReminder(a, 'Secret meeting with Kale');
    await runRemindersTick();

    const [n] = await notificationsOf(a.id);
    expect(n).toMatchObject({
      type: 'diary.reminder',
      title: 'Reminder',
      dedupe_key: `reminder:${reminderId}`,
    });
    expect(n!.body).toContain('Secret meeting with Kale'); // in-app (inside the app) names it
    expect(n!.deep_link).toMatch(
      new RegExp(`^advo360://diary/\\d{4}-\\d{2}-\\d{2}\\?event=${eventId}$`),
    );

    const [m] = push.sent;
    expect(m!.title).toBe('Diary reminder');
    expect(m!.body).toBe('You have a reminder in your diary.');
    expect(JSON.stringify(m)).not.toContain('Secret meeting');
    expect(m!.data).toMatchObject({ notificationId: n!.id, type: 'diary.reminder', eventId });
    expect(m!.data.deepLink).toBe(n!.deep_link);

    const [d] = await deliveriesOf(a.id);
    expect(d).toMatchObject({
      channel: 'push',
      status: 'sent',
      title: 'Diary reminder',
      attempts: 1,
    });
  });

  it('showDetailsOnLockScreen=true adds the case title to a hearing push (never other text)', async () => {
    const a = await user();
    const c = await a.post('/v1/cases', { title: 'Kale v. Joshi', type: 'civil' });
    const date = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const h = await a.post(`/v1/cases/${c.body.id}/hearings`, { date });
    expect(h.status).toBe(201);
    await db
      .updateTable('reminders')
      .set({ fire_at: sql`now() - interval '1 minute'` })
      .where('source_id', '=', h.body.id)
      .where('data', '@>', sql<never>`'{"slot":"morning_of"}'::jsonb`)
      .execute();

    await runRemindersTick();
    expect(push.sent[0]).toMatchObject({
      title: 'Hearing today',
      body: 'You have a hearing today.',
    });

    const put = await a.put('/v1/notifications/prefs', { showDetailsOnLockScreen: true });
    expect(put.status).toBe(200);
    expect(put.body.showDetailsOnLockScreen).toBe(true);
    await notify('hearing.reminder', {
      recipients: [a.id],
      data: { caseId: c.body.id, hearingId: h.body.id, slot: 'evening_before' },
      context: { caseTitle: 'Kale v. Joshi', courtName: null },
    });
    expect(push.sent[1]).toMatchObject({ title: 'Hearing tomorrow', body: 'Kale v. Joshi' });
  });

  it('push turned off for diary reminders → in-app row, no push delivery', async () => {
    const a = await user();
    const put = await a.put('/v1/notifications/prefs', {
      items: [{ type: 'diary.reminder', push: false }],
    });
    expect(put.status).toBe(200);
    expect(put.body.items.find((i: { type: string }) => i.type === 'diary.reminder').push).toBe(
      false,
    );

    const { reminderId } = await dueDiaryReminder(a);
    await runRemindersTick();
    expect((await reminderRow(reminderId)).status).toBe('sent');
    expect(await notificationsOf(a.id)).toHaveLength(1);
    expect(await deliveriesOf(a.id)).toHaveLength(0);
    expect(push.sent).toHaveLength(0);
  });

  it('source gone → cancelled, nothing sent', async () => {
    const a = await user();
    const r = await db
      .insertInto('reminders')
      .values({
        user_id: a.id,
        source_type: 'hearing',
        source_id: randomUUID(),
        type: 'hearing.reminder',
        fire_at: sql`now() - interval '1 minute'`,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    expect(await runRemindersTick()).toMatchObject({ cancelled: 1, sent: 0 });
    expect((await reminderRow(r.id)).status).toBe('cancelled');
    expect(await notificationsOf(a.id)).toHaveLength(0);
  });

  it('a failing send is retried with backoff, then failed after 3 attempts', async () => {
    const a = await user();
    const { reminderId } = await dueDiaryReminder(a);
    // An unknown event type makes notify throw (same path as a database error).
    await db
      .updateTable('reminders')
      .set({ type: 'bogus.event' })
      .where('id', '=', reminderId)
      .execute();

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const report = await runRemindersTick();
      expect(report.claimed).toBe(1);
      const row = await reminderRow(reminderId);
      expect(row.attempts).toBe(attempt);
      if (attempt < 3) {
        expect(row.status).toBe('pending');
        expect(new Date(row.next_attempt_at!).getTime()).toBeGreaterThan(Date.now());
        expect(await runRemindersTick()).toMatchObject({ claimed: 0 }); // not due yet
        await db
          .updateTable('reminders')
          .set({ next_attempt_at: sql`now() - interval '1 second'` })
          .where('id', '=', reminderId)
          .execute();
      } else {
        expect(row.status).toBe('failed');
        expect(row.last_error).toContain('unknown notification event');
      }
    }
  });

  it('two ticks at once never send the same reminder twice (SKIP LOCKED)', async () => {
    const a = await user();
    for (let i = 0; i < 5; i += 1) await dueDiaryReminder(a, `Task ${i}`);
    const [r1, r2] = await Promise.all([runRemindersTick(), runRemindersTick()]);
    expect(r1.sent + r2.sent).toBe(5);
    expect(await notificationsOf(a.id)).toHaveLength(5);
    expect(push.sent).toHaveLength(5);
  });

  it('the tick is skipped while another process holds the lock; job_runs records a run', async () => {
    await redis.set('advo:lock:reminders', 'someone-else', 'PX', 10_000);
    expect(await remindersTick()).toEqual({ ran: false, reason: 'held' });
    await redis.del('advo:lock:reminders');
    const result = await remindersTick();
    expect(result.ran).toBe(true);
    const run = await db
      .selectFrom('job_runs')
      .selectAll()
      .where('name', '=', 'reminders')
      .executeTakeFirstOrThrow();
    expect(run).toMatchObject({ last_status: 'ok', runs: 1 });
    expect(run.last_report).toMatchObject({ expired: 0, claimed: 0 });
  });
});

// ---------------------------------------------------------------------------------------------
describe('notify()', () => {
  it('dedupe: the same key twice → one row, one push', async () => {
    const a = await user();
    const opts = { recipients: [a.id], data: { submissionId: randomUUID() }, dedupeKey: 'k1' };
    const [first] = await notify('verification.approved', opts);
    const [second] = await notify('verification.approved', opts);
    expect(first!.created).toBe(true);
    expect(second!.created).toBe(false);
    expect(await notificationsOf(a.id)).toHaveLength(1);
    expect(push.sent).toHaveLength(1);
  });

  it('one push per signed-in device with a token; devices without a token get none', async () => {
    const a = await user('advocate');
    // second session (another device) with a token, third without
    await signInWithGoogle(app, a.idToken, testDevice({ pushToken: 'tok-second' }));
    await signInWithGoogle(app, a.idToken, testDevice());
    await notify('advocate.reinstated', { recipients: [a.id] });
    expect(push.sent).toHaveLength(2);
    expect(await deliveriesOf(a.id)).toHaveLength(2);
  });

  it('SOS types ignore preferences', async () => {
    const a = await user();
    await db
      .insertInto('notification_prefs')
      .values({ user_id: a.id, type: 'sos.incoming', push: false })
      .execute();
    await notify('sos.incoming', {
      recipients: [a.id],
      data: { incidentId: randomUUID(), distanceKm: 2 },
    });
    expect(push.sent).toHaveLength(1);
    expect(push.sent[0]!.priority).toBe('critical');
  });

  it('SMS / email are disabled: no delivery rows for them; SMS-only events write nothing', async () => {
    const a = await user();
    await notify('limitation.reminder', {
      recipients: [a.id],
      data: { calcId: randomUUID(), daysBefore: 7, lastDate: '2027-02-01' },
    });
    const ds = await deliveriesOf(a.id);
    expect(ds.map((d) => d.channel)).toEqual(['push']);
    expect(push.sent[0]).toMatchObject({
      title: 'Limitation deadline in 7 days',
      body: 'A limitation deadline is coming up. Open Advo360 to check.',
    });
    await notify('case.client_invited', { data: { caseId: randomUUID() } });
    expect(await db.selectFrom('notifications').select('id').execute()).toHaveLength(1);
  });

  it('no push text carries sensitive content, for every event (generic by default)', () => {
    for (const [type, spec] of Object.entries(NOTIFICATION_EVENTS)) {
      const r = spec.pushText(
        { caseId: 'c', slot: 'morning_of', daysBefore: 7, kind: 'reminder', distanceKm: 2 },
        {
          caseTitle: 'CASE-TITLE',
          courtName: 'COURT',
          eventTitle: 'EVENT',
          calcTitle: 'CALC',
          time: '10:00',
        },
        false,
      );
      const text = `${r.title} ${r.body ?? ''}`;
      expect(text, type).not.toMatch(/CASE-TITLE|COURT|EVENT|CALC/);
    }
  });

  it('never throws (unknown event, database down)', async () => {
    await expect(notify('nope' as never, { recipients: [randomUUID()] })).resolves.toEqual([]);
    vi.spyOn(db, 'transaction').mockImplementation(() => {
      throw new Error('db down');
    });
    const a = randomUUID();
    await expect(notify('advocate.reinstated', { recipients: [a] })).resolves.toEqual([]);
  });

  it('verification hooks go through notify(): approved → in-app row + push; submitted → nothing', async () => {
    const a = await user();
    verificationNotifier.notify('verification.submitted', a.id, { submissionId: randomUUID() });
    const submissionId = randomUUID();
    verificationNotifier.notify('verification.approved', a.id, { submissionId });
    await vi.waitFor(async () => expect(await notificationsOf(a.id)).toHaveLength(1));
    const [n] = await notificationsOf(a.id);
    expect(n).toMatchObject({ type: 'verification.approved', deep_link: 'advo360://digital-id' });
    await vi.waitFor(() => expect(push.sent).toHaveLength(1));
    expect(push.sent[0]!.title).toBe('Your verification was approved');
  });
});

// ---------------------------------------------------------------------------------------------
describe('push deliveries', () => {
  it('dead token → cleared from every session holding it, delivery failed (no retry)', async () => {
    const a = await user('advocate', 'tok-dead');
    push.results.push({ ok: false, deadToken: true, error: 'UNREGISTERED' });
    await notify('advocate.reinstated', { recipients: [a.id] });
    const [d] = await deliveriesOf(a.id);
    expect(d).toMatchObject({ status: 'failed', next_attempt_at: null });
    expect(d!.error).toContain('dead token');
    const tokens = await db
      .selectFrom('sessions')
      .select('push_token')
      .where('user_id', '=', a.id)
      .execute();
    expect(tokens.every((t) => t.push_token === null)).toBe(true);
  });

  it('temporary failure → retried by the delivery tick, then sent', async () => {
    const a = await user();
    push.results.push({ ok: false, retry: true, error: 'HTTP_503' });
    await notify('advocate.reinstated', { recipients: [a.id] });
    let [d] = await deliveriesOf(a.id);
    expect(d).toMatchObject({ status: 'failed', attempts: 1 });
    expect(d!.next_attempt_at).not.toBeNull();

    expect(await runDeliveriesTick()).toEqual({ processed: 0 }); // 30 s not passed
    await db
      .updateTable('notification_deliveries')
      .set({ next_attempt_at: sql`now() - interval '1 second'` })
      .execute();
    expect(await runDeliveriesTick()).toEqual({ processed: 1 });
    [d] = await deliveriesOf(a.id);
    expect(d).toMatchObject({ status: 'sent', attempts: 2 });
  });

  it('gives up after 3 attempts', async () => {
    const a = await user();
    for (let i = 0; i < 3; i += 1) push.results.push({ ok: false, retry: true, error: 'HTTP_500' });
    await notify('advocate.reinstated', { recipients: [a.id] });
    for (let i = 0; i < 2; i += 1) {
      await db
        .updateTable('notification_deliveries')
        .set({ next_attempt_at: sql`now() - interval '1 second'` })
        .execute();
      await runDeliveriesTick();
    }
    const [d] = await deliveriesOf(a.id);
    expect(d).toMatchObject({ status: 'failed', attempts: 3, next_attempt_at: null });
  });

  it('device signed out after queueing → skipped', async () => {
    const a = await user();
    push.results.push({ ok: false, retry: true, error: 'HTTP_503' });
    await notify('advocate.reinstated', { recipients: [a.id] });
    await db
      .updateTable('sessions')
      .set({ push_token: null })
      .where('user_id', '=', a.id)
      .execute();
    await db
      .updateTable('notification_deliveries')
      .set({ next_attempt_at: sql`now() - interval '1 second'` })
      .execute();
    await runDeliveriesTick();
    const [d] = await deliveriesOf(a.id);
    expect(d!.status).toBe('skipped');
  });
});

// ---------------------------------------------------------------------------------------------
describe('providers', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const saJson = JSON.stringify({
    client_email: 'svc@x.iam.gserviceaccount.com',
    private_key: pem,
  });

  it('default and unknown values → log with warnings, never a throw (EMAIL_PROVIDER=postmark)', () => {
    const none = resolveProviders({});
    expect(none.push.name).toBe('log');
    const odd = resolveProviders({
      PUSH_PROVIDER: 'apns',
      EMAIL_PROVIDER: 'postmark',
      SMS_PRIMARY_PROVIDER: 'msg91',
      SMS_PROVIDER: 'log',
    });
    expect(odd.push.name).toBe('log');
    expect(odd.warnings.join('\n')).toMatch(/PUSH_PROVIDER=apns/);
    expect(odd.warnings.join('\n')).toMatch(/EMAIL_PROVIDER=postmark is ignored/);
    expect(odd.warnings.join('\n')).toMatch(/SMS_PRIMARY_PROVIDER=msg91 is ignored/);
    expect(odd.warnings.join('\n')).not.toMatch(/SMS_PROVIDER=log/);
  });

  it('fcm without keys, or with an unreadable / bad file → log + warning', () => {
    expect(resolveProviders({ PUSH_PROVIDER: 'fcm' }).push.name).toBe('log');
    const missing = resolveProviders(
      { PUSH_PROVIDER: 'fcm', FCM_PROJECT_ID: 'p', FCM_SERVICE_ACCOUNT_PATH: '/nope.json' },
      () => {
        throw new Error('ENOENT');
      },
    );
    expect(missing.push.name).toBe('log');
    expect(missing.warnings[0]).toMatch(/can't be used/);
    expect(
      resolveProviders(
        { PUSH_PROVIDER: 'fcm', FCM_PROJECT_ID: 'p', FCM_SERVICE_ACCOUNT_PATH: 'x' },
        () => '{}',
      ).push.name,
    ).toBe('log');
  });

  it('fcm with keys + a readable file → fcm', () => {
    const r = resolveProviders(
      { PUSH_PROVIDER: 'FCM', FCM_PROJECT_ID: 'p', FCM_SERVICE_ACCOUNT_PATH: 'x' },
      () => saJson,
    );
    expect(r.push.name).toBe('fcm');
    expect(r.warnings).toEqual([]);
  });

  describe('FCM HTTP v1 (mocked fetch)', () => {
    const message: PushMessage = {
      token: 'device-token',
      platform: 'ios',
      title: 'Hearing tomorrow',
      body: 'You have a hearing tomorrow.',
      data: { notificationId: 'n1', type: 'hearing.reminder' },
      priority: 'normal',
    };
    function mockFetch(send: () => Response) {
      const calls: { url: string; init: RequestInit }[] = [];
      const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        if (String(url).includes('oauth2')) {
          return new Response(JSON.stringify({ access_token: 'at', expires_in: 3600 }), {
            status: 200,
          });
        }
        return send();
      });
      return { fn: fn as unknown as typeof fetch, calls };
    }
    const sa = { client_email: 'svc@x.iam.gserviceaccount.com', private_key: pem };

    it('success → message id; OAuth token cached', async () => {
      const f = mockFetch(
        () => new Response(JSON.stringify({ name: 'projects/p/messages/1' }), { status: 200 }),
      );
      const fcm = createFcmProvider({ projectId: 'p', serviceAccount: sa, fetch: f.fn });
      expect(await fcm.send(message)).toEqual({ ok: true, messageId: 'projects/p/messages/1' });
      await fcm.send(message);
      expect(f.calls.filter((c) => c.url.includes('oauth2'))).toHaveLength(1);
      const sendCall = f.calls.find((c) => c.url.includes('messages:send'))!;
      expect(sendCall.url).toBe('https://fcm.googleapis.com/v1/projects/p/messages:send');
      expect((sendCall.init.headers as Record<string, string>).authorization).toBe('Bearer at');
      const body = JSON.parse(String(sendCall.init.body));
      expect(body.message).toMatchObject({
        token: 'device-token',
        notification: { title: 'Hearing tomorrow' },
        data: message.data,
      });
    });

    it('UNREGISTERED → deadToken; 503 → retry; 400 other → final', async () => {
      const unregistered = mockFetch(
        () =>
          new Response(
            JSON.stringify({
              error: {
                code: 404,
                status: 'NOT_FOUND',
                message: 'not found',
                details: [{ errorCode: 'UNREGISTERED' }],
              },
            }),
            { status: 404 },
          ),
      );
      expect(
        await createFcmProvider({
          projectId: 'p',
          serviceAccount: sa,
          fetch: unregistered.fn,
        }).send(message),
      ).toMatchObject({ ok: false, deadToken: true });
      const down = mockFetch(() => new Response('{}', { status: 503 }));
      expect(
        await createFcmProvider({ projectId: 'p', serviceAccount: sa, fetch: down.fn }).send(
          message,
        ),
      ).toMatchObject({ ok: false, retry: true });
      const bad = mockFetch(
        () =>
          new Response(
            JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: 'bad data payload' } }),
            { status: 400 },
          ),
      );
      expect(
        await createFcmProvider({ projectId: 'p', serviceAccount: sa, fetch: bad.fn }).send(
          message,
        ),
      ).toMatchObject({ ok: false, retry: false });
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('routes /v1/notifications', () => {
  async function seed(u: User, n: number) {
    for (let i = 0; i < n; i += 1) {
      await notify('advocate.reinstated', { recipients: [u.id], dedupeKey: `seed-${i}` });
    }
  }

  it('401 without a token', async () => {
    for (const [method, p] of [
      ['get', '/v1/notifications'],
      ['get', '/v1/notifications/unread-count'],
      ['post', '/v1/notifications/read'],
      ['get', '/v1/notifications/prefs'],
      ['put', '/v1/notifications/prefs'],
    ] as const) {
      const res = await request(app)[method](p).send({});
      expect(res.status, p).toBe(401);
    }
  });

  it('403 for an admin token on app routes (admins have no app notifications)', async () => {
    const admin = await signedInAdmin(app, ['super']);
    const res = await request(app).get('/v1/notifications').set(bearer(admin.accessToken));
    expect([401, 403]).toContain(res.status);
  });

  it('list: newest first, cursor pages, unread filter; unread-count = counts.notifications', async () => {
    const a = await user();
    await seed(a, 5);
    const first = await a.get('/v1/notifications?limit=2');
    expect(first.status).toBe(200);
    expect(first.body.items).toHaveLength(2);
    expect(first.body.items[0]).toMatchObject({
      type: 'advocate.reinstated',
      readAt: null,
      deepLink: 'advo360://home',
    });
    const second = await a.get(`/v1/notifications?limit=2&cursor=${first.body.nextCursor}`);
    const third = await a.get(`/v1/notifications?limit=2&cursor=${second.body.nextCursor}`);
    expect(third.body.items).toHaveLength(1);
    expect(third.body.nextCursor).toBeNull();
    const ids = [...first.body.items, ...second.body.items, ...third.body.items].map(
      (i: { id: string }) => i.id,
    );
    expect(ids).toEqual([...ids].sort().reverse());

    expect((await a.get('/v1/notifications/unread-count')).body).toEqual({ count: 5 });
    expect((await a.get('/v1/me')).body.counts.notifications).toBe(5);

    const read = await a.post('/v1/notifications/read', { ids: [ids[0], ids[1]] });
    expect(read.body).toEqual({ updated: 2 });
    const unread = await a.get('/v1/notifications?unread=true');
    expect(unread.body.items).toHaveLength(3);
    expect((await a.get('/v1/notifications/unread-count')).body).toEqual({ count: 3 });

    expect((await a.post('/v1/notifications/read', { all: true })).body).toEqual({ updated: 3 });
    expect((await a.get('/v1/notifications/unread-count')).body).toEqual({ count: 0 });
    expect((await a.get('/v1/me')).body.counts.notifications).toBe(0);
  });

  it("another user's notifications are never listed, counted or marked", async () => {
    const a = await user();
    const b = await user('client');
    await seed(a, 2);
    const theirIds = (await notificationsOf(a.id)).map((n) => n.id);
    expect((await b.get('/v1/notifications')).body.items).toEqual([]);
    expect((await b.post('/v1/notifications/read', { ids: theirIds })).body).toEqual({
      updated: 0,
    });
    expect((await a.get('/v1/notifications/unread-count')).body).toEqual({ count: 2 });
  });

  it('validation: read body, cursor, limit', async () => {
    const a = await user();
    const both = await a.post('/v1/notifications/read', { ids: [randomUUID()], all: true });
    expect(both.status).toBe(400);
    expect(both.body.error.details.fields[0].path).toBe('ids');
    const none = await a.post('/v1/notifications/read', {});
    expect(none.status).toBe(400);
    const badId = await a.post('/v1/notifications/read', { ids: ['x'] });
    expect(badId.body.error.details.fields[0].path).toBe('ids.0');
    expect((await a.get('/v1/notifications?cursor=zzz')).status).toBe(400);
    expect((await a.get('/v1/notifications?limit=500')).status).toBe(400);
  });

  it('prefs: role-specific list, defaults on, SOS not editable; PUT validates types', async () => {
    const a = await user();
    const res = await a.get('/v1/notifications/prefs');
    expect(res.status).toBe(200);
    expect(res.body.showDetailsOnLockScreen).toBe(false);
    const types = res.body.items.map((i: { type: string }) => i.type);
    expect(types).toEqual(
      expect.arrayContaining([
        'hearing.reminder',
        'diary.reminder',
        'limitation.reminder',
        'sos.incoming',
      ]),
    );
    expect(res.body.items.find((i: { type: string }) => i.type === 'sos.incoming')).toMatchObject({
      editable: false,
      push: true,
    });
    // every type starts on, except legal-update pushes (Module 20a: off until turned on)
    expect(
      res.body.items
        .filter((i: { type: string }) => i.type !== 'updates.new')
        .every((i: { push: boolean }) => i.push),
    ).toBe(true);

    const client = await user('client');
    const clientTypes = (await client.get('/v1/notifications/prefs')).body.items.map(
      (i: { type: string }) => i.type,
    );
    expect(clientTypes).not.toContain('hearing.reminder');

    const bad = await a.put('/v1/notifications/prefs', {
      items: [
        { type: 'diary.reminder', push: false },
        { type: 'sos.incoming', push: false },
        { type: 'nope', push: false },
      ],
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.fields.map((f: { path: string }) => f.path)).toEqual([
      'items.1.type',
      'items.2.type',
    ]);
    const clientBad = await client.put('/v1/notifications/prefs', {
      items: [{ type: 'hearing.reminder', push: false }],
    });
    expect(clientBad.status).toBe(400);
    expect((await a.put('/v1/notifications/prefs', {})).status).toBe(400);
    const extra = await a.put('/v1/notifications/prefs', { showDetailsOnLockScreen: true, foo: 1 });
    expect(extra.body.error.details.fields[0].path).toBe('foo');

    const ok = await a.put('/v1/notifications/prefs', {
      items: [{ type: 'hearing.reminder', push: false }],
    });
    expect(ok.body.items.find((i: { type: string }) => i.type === 'hearing.reminder').push).toBe(
      false,
    );
    // b's prefs are untouched
    expect(
      (await client.get('/v1/notifications/prefs')).body.items
        .filter((i: { type: string }) => i.type !== 'updates.new')
        .every((i: { push: boolean }) => i.push),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
describe('admin: jobs + test push', () => {
  it('GET /v1/admin/jobs (super) lists every job; verifier → 403', async () => {
    const sup = await signedInAdmin(app, ['super']);
    const res = await request(app).get('/v1/admin/jobs').set(bearer(sup.accessToken));
    expect(res.status).toBe(200);
    expect(res.body.purgeMode).toBe('report');
    expect(res.body.items.map((j: { name: string }) => j.name)).toEqual([
      'reminders',
      ...PERIODIC_JOBS.map((j) => j.name),
    ]);
    expect(res.body.items.find((j: { name: string }) => j.name === 'courts.sync').enabled).toBe(
      false,
    );
    const verifier = await signedInAdmin(app, ['verifier']);
    expect(
      (await request(app).get('/v1/admin/jobs').set(bearer(verifier.accessToken))).status,
    ).toBe(403);
    expect((await request(app).get('/v1/admin/jobs')).status).toBe(401);
  });

  it('POST /v1/admin/notifications/test sends to every device and is audited; 404 / 403 / 400', async () => {
    const a = await user();
    const sup = await signedInAdmin(app, ['super']);
    const res = await request(app)
      .post('/v1/admin/notifications/test')
      .set(bearer(sup.accessToken))
      .send({ userId: a.id });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.deliveries).toHaveLength(1);
    expect(res.body.deliveries[0]).toMatchObject({ status: 'sent', error: null });
    expect(res.body.deliveries[0].target).toMatch(/^….{6}$/);
    expect(push.sent[0]!.title).toBe('Test notification');
    const audit = await db
      .selectFrom('audit_logs')
      .selectAll()
      .where('action', '=', 'notification.test')
      .execute();
    expect(audit).toHaveLength(1);

    const missing = await request(app)
      .post('/v1/admin/notifications/test')
      .set(bearer(sup.accessToken))
      .send({ userId: randomUUID() });
    expect(missing.status).toBe(404);
    const bad = await request(app)
      .post('/v1/admin/notifications/test')
      .set(bearer(sup.accessToken))
      .send({ userId: 'x' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.fields[0].path).toBe('userId');
    const verifier = await signedInAdmin(app, ['verifier']);
    expect(
      (
        await request(app)
          .post('/v1/admin/notifications/test')
          .set(bearer(verifier.accessToken))
          .send({ userId: a.id })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post('/v1/admin/notifications/test')
          .set(bearer(a.token))
          .send({ userId: a.id })
      ).status,
    ).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------------
describe('periodic jobs', () => {
  async function account(daysAgo: number) {
    const u = await user('client');
    await db
      .updateTable('users')
      .set({ deletion_requested_at: sql`now() - make_interval(days => ${daysAgo})` })
      .where('id', '=', u.id)
      .execute();
    return u.id;
  }
  const exists = async (id: string) =>
    (await db.selectFrom('users').select('id').where('id', '=', id).executeTakeFirst()) !==
    undefined;
  const job = (name: string) => PERIODIC_JOBS.find((j) => j.name === name)!;

  it('report mode deletes nothing and records what it WOULD delete', async () => {
    const old = await account(31);
    const recent = await account(29);
    const result = await runPeriodicJob(job('purge.accounts'));
    expect(result.ran).toBe(true);
    expect(await exists(old)).toBe(true);
    expect(await exists(recent)).toBe(true);
    const run = await db
      .selectFrom('job_runs')
      .selectAll()
      .where('name', '=', 'purge.accounts')
      .executeTakeFirstOrThrow();
    expect(run.last_status).toBe('ok');
    expect(run.last_report).toMatchObject({ mode: 'report', wouldDelete: 1, sampleIds: [old] });
  });

  it('delete mode purges accounts > 30 days (not 29), an admin delete only after its restore window; re-run is a no-op', async () => {
    const old = await account(31);
    const recent = await account(29);
    const adminDeleted = await account(31);
    await db
      .updateTable('users')
      .set({ status: 'deleted', deleted_at: sql`now() - interval '2 days'` })
      .where('id', '=', adminDeleted)
      .execute();
    expect(await job('purge.accounts').run('delete')).toMatchObject({ purged: 1, failed: 0 });
    expect(await exists(old)).toBe(false);
    expect(await exists(recent)).toBe(true);
    expect(await exists(adminDeleted)).toBe(true);
    expect(await job('purge.accounts').run('delete')).toMatchObject({ purged: 0 });
    const audit = await db
      .selectFrom('audit_logs')
      .select('target_id')
      .where('action', '=', 'user.purged')
      .execute();
    expect(audit.map((r) => r.target_id)).toEqual([old]);
  });

  it('purge.cases: report counts, delete purges cases deleted > 30 days', async () => {
    const a = await user();
    const c1 = await a.post('/v1/cases', { title: 'Old', type: 'civil' });
    const c2 = await a.post('/v1/cases', { title: 'New', type: 'civil' });
    await db
      .updateTable('cases')
      .set({ deleted_at: sql`now() - interval '31 days'` })
      .where('id', '=', c1.body.id)
      .execute();
    await db
      .updateTable('cases')
      .set({ deleted_at: sql`now() - interval '29 days'` })
      .where('id', '=', c2.body.id)
      .execute();
    expect(await job('purge.cases').run('report')).toEqual({ wouldDelete: 1 });
    expect(await db.selectFrom('cases').select('id').execute()).toHaveLength(2);
    expect(await job('purge.cases').run('delete')).toEqual({ deleted: 1 });
    expect(await db.selectFrom('cases').select('id').execute()).toHaveLength(1);
  });

  it('every job in report mode runs without deleting; courts.sync is disabled', async () => {
    for (const j of PERIODIC_JOBS.filter((x) => x.destructive)) {
      const report = await j.run('report');
      expect(
        Object.keys(report).some((k) => k.startsWith('would')),
        j.name,
      ).toBe(true);
    }
    expect(isDue(job('courts.sync'), new Date(), null)).toBe(false);
  });

  it('schedules: due once per slot (IST daily, hourly)', async () => {
    const now = new Date('2027-01-10T00:00:00Z'); // 05:30 IST
    const slot = latestSlot({ kind: 'daily', at: '03:00' }, now);
    expect(slot.toISOString()).toBe('2027-01-09T21:30:00.000Z'); // 03:00 IST today
    expect(isDue(job('purge.accounts'), now, null)).toBe(true);
    expect(isDue(job('purge.accounts'), now, new Date('2027-01-09T21:31:00Z'))).toBe(false);
    expect(isDue(job('purge.accounts'), now, new Date('2027-01-08T21:31:00Z'))).toBe(true);
    expect(
      latestSlot({ kind: 'hourly', minute: 15 }, new Date('2027-01-10T10:05:00Z')).toISOString(),
    ).toBe('2027-01-10T09:15:00.000Z');

    // Runs are recorded with the real clock, so use it here.
    const ran = await periodicTick();
    expect(ran).toEqual(PERIODIC_JOBS.filter((j) => j.enabled).map((j) => j.name));
    expect(await periodicTick()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
describe('migration 010', () => {
  it('runs again on a database with data (pending reminders, notifications) without changing it', async () => {
    const a = await user();
    const { reminderId } = await dueDiaryReminder(a);
    await notify('advocate.reinstated', { recipients: [a.id], dedupeKey: 'x' });
    const before = {
      reminder: await reminderRow(reminderId),
      notifications: await notificationsOf(a.id),
      deliveries: await deliveriesOf(a.id),
    };
    const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    try {
      await client.query(
        await readFile(path.resolve('db/migrations/010_notifications.sql'), 'utf8'),
      );
    } finally {
      await client.end();
    }
    expect(await reminderRow(reminderId)).toEqual(before.reminder);
    expect(await notificationsOf(a.id)).toEqual(before.notifications);
    expect(await deliveriesOf(a.id)).toEqual(before.deliveries);
    expect(before.reminder.status).toBe('pending');
  });
});

// ---------------------------------------------------------------------------------------------
describe('admin notifications', () => {
  const adminRows = (adminId: string) =>
    db.selectFrom('admin_notifications').selectAll().where('admin_id', '=', adminId).execute();

  it('submitted (real enrolment flow) → each active verifier + super gets one row; moderator and disabled admins do not', async () => {
    const verifier = await createTestAdmin(['verifier']);
    const sup = await createTestAdmin(['super']);
    const moderator = await createTestAdmin(['moderator']);
    const disabled = await createTestAdmin(['verifier']);
    await db
      .updateTable('admin_users')
      .set({ status: 'disabled' })
      .where('id', '=', disabled.id)
      .execute();

    const { submissionId } = await submittedEnrolment(app, { rollName: 'Asha Kulkarni' });
    await vi.waitFor(async () => expect(await adminRows(sup.id)).toHaveLength(1));
    const [v] = await adminRows(verifier.id);
    expect(v).toMatchObject({
      type: 'verification.submitted',
      title: 'New verification waiting for review',
      data: { submissionId },
      read_at: null,
    });
    expect(await adminRows(moderator.id)).toHaveLength(0);
    expect(await adminRows(disabled.id)).toHaveLength(0);

    // dedupe: the same submission again → still one row each
    const sub = await db
      .selectFrom('verification_submissions')
      .select('advocate_id')
      .where('id', '=', submissionId)
      .executeTakeFirstOrThrow();
    await notifyVerificationSubmitted(sub.advocate_id, submissionId);
    expect(await adminRows(verifier.id)).toHaveLength(1);

    // an admin created afterwards sees nothing old
    const later = await createTestAdmin(['super']);
    expect(await adminRows(later.id)).toHaveLength(0);
  });

  it('overdue: only after 24 h, sent once (not every hour), recorded in job_runs', async () => {
    const verifier = await createTestAdmin(['verifier']);
    const { submissionId } = await submittedEnrolment(app);
    const job = PERIODIC_JOBS.find((j) => j.name === 'verification.overdue')!;
    expect(await job.run('report')).toEqual({ overdue: 0, notified: 0 });

    await db
      .updateTable('verification_submissions')
      .set({ submitted_at: sql`now() - interval '25 hours'` })
      .where('id', '=', submissionId)
      .execute();
    const run = await runPeriodicJob(job);
    expect(run.ran).toBe(true);
    expect(await job.run('report')).toEqual({ overdue: 1, notified: 0 }); // second hour: nothing new
    const rows = (await adminRows(verifier.id)).filter((r) => r.type === 'verification.overdue');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.data).toEqual({ submissionId });
    const rec = await db
      .selectFrom('job_runs')
      .selectAll()
      .where('name', '=', 'verification.overdue')
      .executeTakeFirstOrThrow();
    expect(rec.last_report).toMatchObject({ overdue: 1, notified: 1 });
  });

  it("routes: own list / unread-count / read; never another admin's; app token → 401", async () => {
    const a1 = await signedInAdmin(app, ['verifier']);
    const a2 = await signedInAdmin(app, ['super']);
    const mod = await signedInAdmin(app, ['moderator']);
    for (let i = 0; i < 3; i += 1) {
      await deliverAdminEvent('verification.submitted', {
        data: { submissionId: randomUUID() },
        context: { advocateName: `A${i}` },
      });
    }
    const get = (t: string, p: string) => request(app).get(p).set(bearer(t));
    const post = (t: string, p: string, b: object) => request(app).post(p).set(bearer(t)).send(b);

    const list = await get(a1.accessToken, '/v1/admin/notifications?limit=2');
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(2);
    expect(list.body.items[0]).toMatchObject({
      type: 'verification.submitted',
      body: 'A2',
      readAt: null,
    });
    const next = await get(
      a1.accessToken,
      `/v1/admin/notifications?limit=2&cursor=${list.body.nextCursor}`,
    );
    expect(next.body.items).toHaveLength(1);
    expect((await get(a1.accessToken, '/v1/admin/notifications/unread-count')).body).toEqual({
      count: 3,
    });

    // a2's ids can't be read / marked by a1
    const a2Ids = (await adminRows(a2.id)).map((r) => r.id);
    expect(
      (await post(a1.accessToken, '/v1/admin/notifications/read', { ids: a2Ids })).body,
    ).toEqual({ updated: 0 });
    expect((await get(a2.accessToken, '/v1/admin/notifications/unread-count')).body).toEqual({
      count: 3,
    });
    const a1Ids = list.body.items.map((i: { id: string }) => i.id);
    expect(list.body.items.some((i: { id: string }) => a2Ids.includes(i.id))).toBe(false);

    expect(
      (await post(a1.accessToken, '/v1/admin/notifications/read', { ids: a1Ids })).body,
    ).toEqual({ updated: 2 });
    expect(
      (await get(a1.accessToken, '/v1/admin/notifications?unread=true')).body.items,
    ).toHaveLength(1);
    expect(
      (await post(a1.accessToken, '/v1/admin/notifications/read', { all: true })).body,
    ).toEqual({ updated: 1 });
    expect((await get(a1.accessToken, '/v1/admin/notifications/unread-count')).body).toEqual({
      count: 0,
    });

    // moderator: role allowed, but nothing addressed to it
    expect((await get(mod.accessToken, '/v1/admin/notifications')).body.items).toEqual([]);

    const bad = await post(a1.accessToken, '/v1/admin/notifications/read', {});
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.fields[0].path).toBe('ids');

    const app1 = await user();
    for (const p of ['/v1/admin/notifications', '/v1/admin/notifications/unread-count']) {
      expect((await get(app1.token, p)).status).toBe(401);
      expect((await request(app).get(p)).status).toBe(401);
    }
    expect((await post(app1.token, '/v1/admin/notifications/read', { all: true })).status).toBe(
      401,
    );
  });

  it('future admin events are disabled (no rows)', async () => {
    await createTestAdmin(['super', 'moderator']);
    expect(await deliverAdminEvent('premium.payment_issue')).toBe(0);
    expect(await db.selectFrom('admin_notifications').select('id').execute()).toHaveLength(0);
    // Switched on with the courts framework.
    expect(await deliverAdminEvent('court_request.new')).toBe(1);
  });
});
