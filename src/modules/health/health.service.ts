import { sql } from 'kysely';
import { env } from '../../config/env.js';
import { db } from '../../db/kysely.js';
import { redis } from '../../lib/redis.js';
import { withTimeout } from '../../lib/timeout.js';

const CHECK_TIMEOUT_MS = 2_000;

export interface DependencyCheck {
  status: 'up' | 'down';
  latencyMs: number;
  error?: string;
}

export interface HealthReport {
  status: 'ok' | 'degraded';
  uptimeSec: number;
  timestamp: string;
  checks: { database: DependencyCheck; redis: DependencyCheck };
}

async function check(name: string, probe: () => Promise<unknown>): Promise<DependencyCheck> {
  const started = performance.now();
  try {
    await withTimeout(probe(), CHECK_TIMEOUT_MS, name);
    return { status: 'up', latencyMs: Math.round(performance.now() - started) };
  } catch (err) {
    return {
      status: 'down',
      latencyMs: Math.round(performance.now() - started),
      // Internal error text only when explicitly enabled (see EXPOSE_ERROR_DETAILS).
      ...(env.EXPOSE_ERROR_DETAILS ? { error: (err as Error).message } : {}),
    };
  }
}

export async function getHealth(): Promise<HealthReport> {
  const [database, redisCheck] = await Promise.all([
    check('database', () => sql`SELECT 1`.execute(db)),
    check('redis', () => redis.ping()),
  ]);
  const allUp = database.status === 'up' && redisCheck.status === 'up';
  return {
    status: allUp ? 'ok' : 'degraded',
    uptimeSec: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
    checks: { database, redis: redisCheck },
  };
}
