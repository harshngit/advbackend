import { randomUUID } from 'node:crypto';
import { redis } from '../../../lib/redis.js';

/**
 * Client-side rate limiter for eCourtsIndia (shared by every process through Redis), set below the
 * provider's limits (100/min, 3,000/h, 50,000/day, 10 concurrent — Part A A3) so jobs never hit
 * them: 80/min, 2,500/h, 40,000/day, 8 at a time. A slot is held until release() or its TTL.
 */
export const LIMITS = { perMinute: 80, perHour: 2500, perDay: 40000, concurrent: 8 };
const SLOT_TTL_MS = 140_000; // longer than the slowest call (order-ai 130 s)

const ACQUIRE = `
local now = tonumber(ARGV[1])
redis.call('zremrangebyscore', KEYS[4], '-inf', now)
if redis.call('zcard', KEYS[4]) >= tonumber(ARGV[5]) then return 1 end
if tonumber(redis.call('get', KEYS[1]) or '0') >= tonumber(ARGV[2]) then return 2 end
if tonumber(redis.call('get', KEYS[2]) or '0') >= tonumber(ARGV[3]) then return 3 end
if tonumber(redis.call('get', KEYS[3]) or '0') >= tonumber(ARGV[4]) then return 4 end
redis.call('incr', KEYS[1]) redis.call('pexpire', KEYS[1], 61000)
redis.call('incr', KEYS[2]) redis.call('pexpire', KEYS[2], 3601000)
redis.call('incr', KEYS[3]) redis.call('pexpire', KEYS[3], 86401000)
redis.call('zadd', KEYS[4], now + tonumber(ARGV[6]), ARGV[7])
return 0`;

export class LimiterBusyError extends Error {
  constructor() {
    super('eCourtsIndia client limiter: no slot in time');
    this.name = 'LimiterBusyError';
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits up to `maxWaitMs` for a slot; returns a release function. */
export async function acquireSlot(maxWaitMs: number, bucket = 'all'): Promise<() => Promise<void>> {
  const token = randomUUID();
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    const now = Date.now();
    const minute = Math.floor(now / 60_000);
    const hour = Math.floor(now / 3_600_000);
    const day = Math.floor(now / 86_400_000);
    const base = `advo:court:rl:${bucket}`;
    const result = Number(
      await redis.eval(
        ACQUIRE,
        4,
        `${base}:m:${minute}`,
        `${base}:h:${hour}`,
        `${base}:d:${day}`,
        `advo:court:rl:sem`,
        String(now),
        String(LIMITS.perMinute),
        String(LIMITS.perHour),
        String(LIMITS.perDay),
        String(LIMITS.concurrent),
        String(SLOT_TTL_MS),
        token,
      ),
    );
    if (result === 0) {
      return async () => {
        await redis.zrem('advo:court:rl:sem', token).catch(() => undefined);
      };
    }
    // Concurrency: retry soon. Minute window: wait for the next minute. Hour/day: give up.
    const waitMs = result === 1 ? 200 : result === 2 ? 60_000 - (now % 60_000) + 10 : Infinity;
    if (Date.now() + Math.min(waitMs, 1e12) > deadline) throw new LimiterBusyError();
    await sleep(waitMs);
  }
}
