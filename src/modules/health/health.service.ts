import { sql } from 'kysely';
import { env } from '../../config/env.js';
import { db } from '../../db/kysely.js';
import { providerHealth } from '../../lib/providers/index.js';
import { redis } from '../../lib/redis.js';
import { realtimeServer } from '../../realtime/publish.js';
import { storageHealth, type StorageHealth } from '../../lib/storage.js';
import { withTimeout } from '../../lib/timeout.js';

const CHECK_TIMEOUT_MS = 2_000;

export interface DependencyCheck {
  status: 'up' | 'down';
  latencyMs: number;
  error?: string;
}

/**
 * File storage (disk). Only 'down' (configured but not writable) degrades /health; 'not_configured'
 * and 'low' (uploads refused) keep it 200 so a deploy health check still passes. No paths shown.
 */
export type StorageCheck = StorageHealth;

export interface HealthReport {
  status: 'ok' | 'degraded';
  uptimeSec: number;
  timestamp: string;
  checks: { database: DependencyCheck; redis: DependencyCheck; storage: StorageCheck };
  /** Notification providers in use. `log` is a warning only (never degrades /health). */
  notifications: ReturnType<typeof providerHealth>;
  /** Socket.IO gateway: attached or not, and sockets on this process. */
  realtime: { enabled: boolean; connections: number };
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
  const [database, redisCheck, storage] = await Promise.all([
    check('database', () => sql`SELECT 1`.execute(db)),
    check('redis', () => redis.ping()),
    storageHealth(),
  ]);
  const allUp = database.status === 'up' && redisCheck.status === 'up' && storage.status !== 'down';
  return {
    status: allUp ? 'ok' : 'degraded',
    uptimeSec: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
    checks: { database, redis: redisCheck, storage },
    notifications: providerHealth(),
    realtime: {
      enabled: realtimeServer() !== null,
      connections: realtimeServer()?.engine.clientsCount ?? 0,
    },
  };
}
