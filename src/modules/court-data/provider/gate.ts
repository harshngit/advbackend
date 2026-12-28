import { env } from '../../../config/env.js';
import {
  COURT_DATA_PRICES,
  type EndpointKey,
  type EndpointPrice,
  priceOf,
} from '../../../config/court-data-prices.js';
import { db } from '../../../db/kysely.js';
import { AppError } from '../../../lib/errors.js';
import { todayIst } from '../../../lib/istDate.js';
import { logger } from '../../../lib/logger.js';
import { redis } from '../../../lib/redis.js';
import { checkEntitlement } from '../../billing/entitlements.js';
import type { Feature } from '../../billing/catalog.js';
import { budgetResetsAt, reserve, settle, type Reservation, type Trigger } from './budget.js';
import { assertAllowed, ENDPOINTS } from './endpoints.js';
import { acquireSlot, LimiterBusyError } from './limiter.js';
import { courtTransport, type TransportResponse } from './transport.js';

/**
 * THE one gate for every eCourtsIndia call (plans/17-court-data.md §0). Nothing else may talk to
 * the provider. Order of checks before a PAID call:
 *   (a) cache / storage hit → return, no call
 *   (b) the same request already in flight → wait for it (Redis lock per endpoint + key)
 *   (c) the user's plan limit (only taps that will cost money)
 *   (d) daily budget: reserve the price (jobs: their share only)
 *   (e) client-side rate limiter
 * then call, settle the reservation (refund when not charged) and log the call.
 */
export type GatedFeature = Exclude<Feature, 'creditsIncluded'>;

export interface ProviderResult {
  status: number;
  data: unknown;
  bytes?: Buffer;
  requestId: string | null;
}

export interface CallOptions<T> {
  endpoint: EndpointKey;
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  trigger: Trigger;
  userId?: string | null;
  /** CNR / filename / query hash for the log (never free text from a user). */
  ref?: string | null;
  /** CNRs / sections billed (per-unit endpoints). */
  units?: number;
  /** Units to reserve when the real count is only known after the call (provisions). */
  reserveUnits?: number;
  /** In-flight dedupe: same endpoint + key → one provider call. */
  dedupeKey?: string;
  /** (a) Returns the stored result, or null to call the provider. */
  cached?: () => Promise<T | null>;
  /** (c) Plan limit checked before a paid user call. */
  entitlement?: GatedFeature;
  /** Decides whether a 2xx answer was charged (e.g. aiAnalysis null → not) and the real units. */
  charge?: (r: ProviderResult) => { charged: boolean; units?: number };
  /** Saves / shapes the result while the dedupe lock is held. */
  store: (r: ProviderResult) => Promise<T>;
  /** How long a user tap may wait for a limiter slot. */
  maxWaitMs?: number;
}

export class CourtProviderError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    readonly endpoint: EndpointKey,
    readonly details: unknown = null,
  ) {
    super(`eCourtsIndia ${endpoint}: HTTP ${status}${code ? ` ${code}` : ''}`);
    this.name = 'CourtProviderError';
  }
}

export const notEnabled = () =>
  new AppError(422, 'COURT_DATA_NOT_ENABLED', 'Court data is not available right now.');

export const budgetReached = () => {
  const resetsAt = budgetResetsAt();
  return new AppError(
    503,
    'COURT_DATA_BUDGET_REACHED',
    'Live court data is paused for today. Saved court data is still shown; try again after midnight.',
    {
      details: { resetsAt },
      retryAfterSec: Math.max(1, Math.ceil((Date.parse(resetsAt) - Date.now()) / 1000)),
    },
  );
};

export const courtBusy = () =>
  new AppError(503, 'COURT_DATA_BUSY', 'Court data is busy. Please try again in a minute.', {
    retryAfterSec: 60,
  });

export const providerFailed = () =>
  new AppError(
    502,
    'COURT_DATA_PROVIDER_ERROR',
    "We couldn't get court data right now. Please try again later.",
  );

/** Test knobs: retry backoff (ms) and the in-flight wait poll. */
export const gateTiming = { backoffBaseMs: 1000, pollMs: 250, maxInflightWaitMs: 135_000 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lockKey = (endpoint: string, key: string) => `advo:court:inflight:${endpoint}:${key}`;
const LOCK_TTL_MS = 150_000;

export const providerEnabled = () => courtTransport() !== null;

/** True when this transport costs real money (log = fake, free). */
const costs = (name: string) => name !== 'log';

async function logCacheHit(o: CallOptions<unknown>) {
  await db
    .insertInto('court_api_calls')
    .values({
      endpoint: o.endpoint,
      method: ENDPOINTS[o.endpoint].method,
      ref: o.ref ?? null,
      units: o.units ?? 1,
      trigger: o.trigger,
      user_id: o.userId ?? null,
      served_from: 'cache',
      day: todayIst(),
    })
    .execute()
    .catch((err) => logger.warn({ err }, 'court call log failed'));
}

async function hit<T>(o: CallOptions<T>): Promise<T | null> {
  if (!o.cached) return null;
  const v = await o.cached();
  if (v !== null) await logCacheHit(o as CallOptions<unknown>);
  return v;
}

/** The gate. See the file comment for the order of checks. */
export async function call<T>(o: CallOptions<T>): Promise<T> {
  const def = ENDPOINTS[o.endpoint];
  assertAllowed(o.endpoint, def.method, o.path); // before anything else

  // (a) cache / storage
  const first = await hit(o);
  if (first !== null) return first;

  const transport = courtTransport();
  if (!transport) throw notEnabled();

  // (b) in-flight dedupe
  let release: (() => Promise<void>) | null = null;
  if (o.dedupeKey) {
    const key = lockKey(o.endpoint, o.dedupeKey);
    const owner = `${process.pid}:${Math.random()}`;
    const deadline = Date.now() + gateTiming.maxInflightWaitMs;
    for (;;) {
      const got = await redis.set(key, owner, 'PX', LOCK_TTL_MS, 'NX');
      if (got === 'OK') {
        release = async () => {
          await redis
            .eval(
              `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`,
              1,
              key,
              owner,
            )
            .catch(() => undefined);
        };
        break;
      }
      if (Date.now() > deadline) throw courtBusy();
      await sleep(gateTiming.pollMs);
      const waited = await hit(o);
      if (waited !== null) return waited;
    }
    // Someone may have finished between our cache check and the lock.
    const again = await hit(o).catch(async (err) => {
      await release?.();
      throw err;
    });
    if (again !== null) {
      await release();
      return again;
    }
  }

  try {
    return await callLocked(o, transport.name);
  } finally {
    await release?.();
  }
}

async function callLocked<T>(o: CallOptions<T>, transportName: string): Promise<T> {
  const def = ENDPOINTS[o.endpoint];
  const tier = env.COURT_DATA_PRICE_TIER;
  const paid = (COURT_DATA_PRICES[o.endpoint] as EndpointPrice).payg > 0 && costs(transportName);
  const reservePaise = paid ? priceOf(o.endpoint, tier, o.reserveUnits ?? o.units ?? 1) : 0;

  // (c) plan limit (only a user tap that will cost money)
  if (paid && o.trigger === 'user' && o.entitlement && o.userId) {
    await checkEntitlement(o.userId, o.entitlement);
  }

  // (d) budget
  let reservation: Reservation | null = { day: todayIst(), paise: 0, trigger: o.trigger };
  if (paid) {
    reservation = await reserve(reservePaise, o.trigger);
    if (!reservation) throw budgetReached();
  }

  const row = await db
    .insertInto('court_api_calls')
    .values({
      endpoint: o.endpoint,
      method: def.method,
      ref: o.ref ?? null,
      units: o.units ?? 1,
      reserved_paise: reservation.paise,
      trigger: o.trigger,
      user_id: o.userId ?? null,
      day: reservation.day,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  const started = Date.now();
  let res: TransportResponse = { status: 0, json: null };
  let settled = false;
  const finish = async (charged: boolean, units: number, r: TransportResponse) => {
    const price = charged && paid ? priceOf(o.endpoint, tier, units) : 0;
    await settle(reservation!, charged && paid, price);
    settled = true;
    const json = r.json as { meta?: { request_id?: string }; error?: { code?: string } } | null;
    await db
      .updateTable('court_api_calls')
      .set({
        http_status: r.status,
        provider_code: json?.error?.code ?? null,
        request_id: json?.meta?.request_id ?? null,
        charged: charged && paid,
        price_paise: price,
        units,
        duration_ms: Date.now() - started,
      })
      .where('id', '=', row.id)
      .execute();
  };

  try {
    // (e) limiter, then the call; 429 / network errors retried with backoff.
    for (let attempt = 0; ; attempt += 1) {
      let releaseSlot: () => Promise<void>;
      try {
        releaseSlot = await acquireSlot(o.maxWaitMs ?? (o.trigger === 'job' ? 120_000 : 5_000));
      } catch (err) {
        if (err instanceof LimiterBusyError) throw courtBusy();
        throw err;
      }
      try {
        res = await courtTransport()!.send({
          method: def.method,
          path: o.path,
          query: o.query,
          body: o.body,
          timeoutSec: def.timeoutSec ?? 30,
        });
      } finally {
        await releaseSlot();
      }
      const retryable = res.status === 429 || res.status === 0;
      // order-ai / order-md: 0 / 524 / 429 TOO_MANY_CONVERSIONS mean "try again later" (the
      // caller retries after 60 s or Retry-After), not retried here.
      if (!retryable || attempt >= 3 || o.endpoint === 'order.ai' || o.endpoint === 'order.md')
        break;
      const backoff = gateTiming.backoffBaseMs * 2 ** attempt;
      await sleep(res.retryAfterSec ? Math.min(res.retryAfterSec * 1000, 60_000) : backoff);
    }

    const json = res.json as { data?: unknown; meta?: { request_id?: string } } | null;
    const result: ProviderResult = {
      status: res.status,
      // Most answers are { data, meta }; a few free ones (facets) are the object itself.
      data:
        json && typeof json === 'object' && 'data' in json ? (json.data ?? null) : (json ?? null),
      bytes: res.bytes,
      requestId: json?.meta?.request_id ?? null,
    };
    if (res.status < 200 || res.status >= 300) {
      // 4xx / 5xx / 524 / timeouts are never charged (Part A A2).
      await finish(false, o.units ?? 1, res);
      const err = (res.json as { error?: { code?: string; details?: unknown } } | null)?.error;
      throw new CourtProviderError(res.status, err?.code ?? null, o.endpoint, err?.details ?? null);
    }
    const c = o.charge?.(result) ?? { charged: true };
    await finish(c.charged, c.units ?? o.units ?? 1, res);
    return await o.store(result);
  } catch (err) {
    if (!settled) await finish(false, o.units ?? 1, res).catch(() => undefined);
    if (err instanceof CourtProviderError || err instanceof AppError) throw err;
    logger.error({ err, endpoint: o.endpoint }, 'court provider call failed');
    throw providerFailed();
  }
}

/** The one exported gate object (`courtProvider.call`). */
export const courtProvider = { call };
