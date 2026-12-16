import { randomUUID } from 'node:crypto';
import { logger } from '../lib/logger.js';
import { redis } from '../lib/redis.js';

/**
 * Redis job lock: `SET advo:lock:<name> <owner> NX PX <ttl>`, renewed while the job runs, released
 * with compare-and-delete (only the owner can release). If Redis is down the job is skipped, never
 * run without the lock.
 */
const OWNER = `${process.pid}-${randomUUID()}`;
const key = (name: string) => `advo:lock:${name}`;

const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
const RENEW = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;

export type LockResult<T> = { ran: true; value: T } | { ran: false; reason: 'held' | 'redis' };

export async function withLock<T>(
  name: string,
  ttlMs: number,
  fn: () => Promise<T>,
): Promise<LockResult<T>> {
  let acquired: string | null;
  try {
    acquired = await redis.set(key(name), OWNER, 'PX', ttlMs, 'NX');
  } catch (err) {
    logger.warn({ err, job: name }, 'job lock: redis unavailable, job skipped');
    return { ran: false, reason: 'redis' };
  }
  if (acquired !== 'OK') return { ran: false, reason: 'held' };

  const renew = setInterval(
    () => {
      redis.eval(RENEW, 1, key(name), OWNER, String(ttlMs)).catch(() => undefined);
    },
    Math.max(1000, Math.floor(ttlMs / 2)),
  );
  renew.unref();
  try {
    return { ran: true, value: await fn() };
  } finally {
    clearInterval(renew);
    await redis.eval(RELEASE, 1, key(name), OWNER).catch(() => undefined);
  }
}
