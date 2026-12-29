import { sql } from 'kysely';
import { courtFlags } from '../modules/court-data/flags.js';
import { runNetworkDigest } from '../modules/feed/feed.service.js';
import { runProxyTick } from '../modules/proxy/proxy.service.js';
import { env } from '../config/env.js';
import { db } from '../db/kysely.js';
import { logger } from '../lib/logger.js';
import { runConsultationExpiry } from '../modules/consultations/consultations.service.js';
import { runOpenRequestsTick } from '../modules/open-requests/open-requests.jobs.js';
import { expirePendingOrders } from '../modules/billing/orders.service.js';
import { expireSubscriptions } from '../modules/billing/plans.service.js';
import { runDeliveriesTick } from '../modules/notifications/deliveries.js';
import { runSosStaleCheck, runSosTick } from '../modules/sos/sos.alerting.js';
import { isDue, PERIODIC_JOBS, purgeMode, type PeriodicJob } from './jobs.js';
import { withLock } from './lock.js';
import { runRemindersTick } from './reminders.job.js';
import { runCourtAutoSync } from '../modules/court-data/sync.job.js';
import { providerEnabled } from '../modules/court-data/provider/gate.js';
import { directoryTick } from '../modules/court-data/directory.js';
import { processOrderAi } from '../modules/court-data/order-ai.js';
import { pollFirFetches } from '../modules/court-data/fir.js';
import { runStreamDiscoveryIfNeverRun } from '../modules/court-data/stream-discovery.js';

/**
 * Background job runner inside the API process (plans/09-notifications.md §2). PM2 runs one
 * process today; every job takes a Redis lock, so a second process later is safe.
 *   reminders     every 30 s
 *   push retries  every 5 s
 *   periodic jobs checked every 60 s (src/jobs/jobs.ts)
 * JOBS_ENABLED=false turns it off (tests call the ticks directly).
 */
const REMINDERS_EVERY_MS = 30_000;
const DELIVERIES_EVERY_MS = 5_000;
const PERIODIC_CHECK_MS = 60_000;
const SOS_TICK_MS = 2_000;
const SOS_STALE_MS = 60_000;
const CONSULTATIONS_EVERY_MS = 5 * 60_000;
const OPEN_REQUESTS_EVERY_MS = 5 * 60_000;

export async function recordStart(name: string): Promise<void> {
  await db
    .insertInto('job_runs')
    .values({ name, last_started_at: new Date(), last_status: 'running', runs: 1 })
    .onConflict((oc) =>
      oc.column('name').doUpdateSet({
        last_started_at: new Date(),
        last_status: 'running',
        runs: sql`job_runs.runs + 1`,
        updated_at: new Date(),
      }),
    )
    .execute();
}

export async function recordFinish(
  name: string,
  status: 'ok' | 'error',
  report: Record<string, unknown> | null,
  error: string | null = null,
): Promise<void> {
  await db
    .updateTable('job_runs')
    .set({
      last_finished_at: new Date(),
      last_status: status,
      last_report: report === null ? null : JSON.stringify(report),
      last_error: error,
      updated_at: new Date(),
    })
    .where('name', '=', name)
    .execute();
}

async function recorded(
  name: string,
  fn: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown> | null> {
  await recordStart(name);
  try {
    const report = await fn();
    await recordFinish(name, 'ok', report);
    return report;
  } catch (err) {
    await recordFinish(name, 'error', null, (err as Error).message?.slice(0, 500) ?? 'error');
    logger.error({ err, job: name }, 'job failed');
    return null;
  }
}

/** One reminders tick under its lock (recorded as job `reminders`). */
export async function remindersTick() {
  return withLock('reminders', 25_000, () =>
    recorded('reminders', async () => ({ ...(await runRemindersTick()) })),
  );
}

/** SOS: activation safety net, widening, repeat pushes, ringing timeouts (every 2 s). */
export async function sosTick() {
  return withLock('sos', 10_000, () => runSosTick());
}

export async function sosStaleTick() {
  return withLock('sos-stale', 50_000, () =>
    recorded('sos.staleCheck', async () => ({ ...(await runSosStaleCheck()) })),
  );
}

/** Consultation requests past their 72 h (or proposed-time) expiry → expired (every 5 min). */
export async function consultationsTick() {
  return withLock('consultations', 4 * 60_000, () =>
    recorded('consultations.expire', async () => ({ ...(await runConsultationExpiry()) })),
  );
}

/** Proxy requests (Module 18a), every 5 min: expiry at the hearing time, auto-complete. */
export async function proxyTick() {
  return withLock('proxy', 4 * 60_000, () =>
    recorded('proxy', async () => ({ ...(await runProxyTick()) })),
  );
}

/** Network digest (Module 18b), hourly: one push per type per user, counts only. */
export async function networkDigestTick() {
  return withLock('network-digest', 10 * 60_000, () =>
    recorded('network.digest', async () => ({ ...(await runNetworkDigest()) })),
  );
}

/** Open client requests (Module 15d), every 5 min. */
export async function openRequestsTick() {
  return withLock('open-requests', 4 * 60_000, () =>
    recorded('open_requests', async () => ({ ...(await runOpenRequestsTick()) })),
  );
}

/** Plans + payments (Module 22), every 5 min: unpaid orders after 30 min, ended paid plans. */
export async function paymentsTick() {
  return withLock('payments', 4 * 60_000, () =>
    recorded('payments.expire', async () => ({
      orders: (await expirePendingOrders()).expired,
      subscriptions: (await expireSubscriptions()).expired,
    })),
  );
}

/**
 * Module 17 court data auto-sync, every 20 s: paid refreshes that finished (free status poll) →
 * Case Detail; due CNRs → one bulk refresh. Nothing at all while COURT_DATA_PROVIDER=none.
 */
const COURT_SYNC_EVERY_MS = 20_000;
export async function courtSyncTick() {
  if (!providerEnabled()) return { ran: false as const, reason: 'off' as const };
  return withLock('court-sync', 10 * 60_000, () =>
    recorded('court_data.sync', async () => ({ ...(await runCourtAutoSync()) })),
  );
}

/** Module 17-6b: one step of the court directory walk, every minute while a run is open. */
export async function courtDirectoryTick() {
  if (!providerEnabled()) return { ran: false as const, reason: 'off' as const };
  return withLock('court-directory', 5 * 60_000, () => directoryTick());
}

/** Module 17-8: queued AI order summaries (COURT_ORDER_AI=on), every 30 s. */
export async function courtOrderAiTick() {
  if (!courtFlags.orderAi() || !providerEnabled())
    return { ran: false as const, reason: 'off' as const };
  return withLock('court-order-ai', 8 * 60_000, () => processOrderAi());
}

/** Module 17-9: FIR copies being fetched from the police portal (COURT_FIR_PDF=on), every 30 s. */
export async function courtFirTick() {
  if (!courtFlags.firPdf() || !providerEnabled())
    return { ran: false as const, reason: 'off' as const };
  return withLock('court-fir', 5 * 60_000, () => pollFirFetches());
}

export async function deliveriesTick() {
  return withLock('deliveries', 30_000, () => runDeliveriesTick());
}

/** Runs one periodic job now (lock + job_runs record). */
export async function runPeriodicJob(job: PeriodicJob) {
  return withLock(`job:${job.name}`, 10 * 60_000, async () => {
    const mode = purgeMode();
    return recorded(job.name, async () => ({
      mode: job.destructive ? mode : 'run',
      ...(await job.run(mode)),
    }));
  });
}

/** Checks every periodic job and runs the ones that are due. */
export async function periodicTick(now = new Date()): Promise<string[]> {
  const rows = await db.selectFrom('job_runs').select(['name', 'last_started_at']).execute();
  const last = new Map(rows.map((r) => [r.name, r.last_started_at]));
  const ran: string[] = [];
  for (const job of PERIODIC_JOBS) {
    const started = last.get(job.name);
    if (!isDue(job, now, started ? new Date(started) : null)) continue;
    const result = await runPeriodicJob(job);
    if (result.ran) {
      ran.push(job.name);
      logger.info({ job: job.name, report: result.value }, 'periodic job finished');
    }
  }
  return ran;
}

const timers: NodeJS.Timeout[] = [];
let running: Promise<unknown> = Promise.resolve();
let stopped = false;

function every(ms: number, name: string, fn: () => Promise<unknown>) {
  let busy = false;
  const timer = setInterval(() => {
    if (busy || stopped) return;
    busy = true;
    running = fn()
      .catch((err: unknown) => logger.error({ err, job: name }, 'runner tick failed'))
      .finally(() => {
        busy = false;
      });
  }, ms);
  timers.push(timer);
}

export function startRunner(): void {
  if (!env.JOBS_ENABLED) {
    logger.warn('job runner disabled (JOBS_ENABLED=false): reminders and purges will not run');
    return;
  }
  stopped = false;
  every(REMINDERS_EVERY_MS, 'reminders', remindersTick);
  every(DELIVERIES_EVERY_MS, 'deliveries', deliveriesTick);
  every(PERIODIC_CHECK_MS, 'periodic', () => periodicTick());
  every(SOS_TICK_MS, 'sos', sosTick);
  every(SOS_STALE_MS, 'sos-stale', sosStaleTick);
  every(CONSULTATIONS_EVERY_MS, 'consultations', consultationsTick);
  every(OPEN_REQUESTS_EVERY_MS, 'open-requests', openRequestsTick);
  every(OPEN_REQUESTS_EVERY_MS, 'proxy', proxyTick);
  every(OPEN_REQUESTS_EVERY_MS, 'payments', paymentsTick);
  every(60 * 60_000, 'network-digest', networkDigestTick);
  every(COURT_SYNC_EVERY_MS, 'court-sync', courtSyncTick);
  every(60_000, 'court-directory', courtDirectoryTick);
  every(30_000, 'court-order-ai', courtOrderAiTick);
  every(30_000, 'court-fir', courtFirTick);
  // Module 17-4b: the first live-stream discovery right after the deploy that adds it (once).
  const firstStreams = setTimeout(() => {
    void withLock('court-live-streams-first', 30 * 60_000, () =>
      runStreamDiscoveryIfNeverRun(),
    ).catch((err: unknown) => logger.warn({ err }, 'first live-stream discovery failed'));
  }, 60_000);
  firstStreams.unref();
  // First reminders tick soon after start (expires the old backlog at once).
  const first = setTimeout(() => {
    running = remindersTick().catch((err: unknown) =>
      logger.error({ err }, 'first reminders tick failed'),
    );
  }, 5_000);
  timers.push(first);
  logger.info({ purgeMode: purgeMode() }, 'job runner started');
}

/** Shutdown: stop scheduling, wait for the tick in progress. */
export async function stopRunner(): Promise<void> {
  stopped = true;
  for (const t of timers) clearInterval(t);
  timers.length = 0;
  await running.catch(() => undefined);
}
