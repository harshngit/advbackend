import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import type { DB } from './types.js';

// Keep `date` columns (hearing dates, limitation dates, holidays) as 'YYYY-MM-DD' strings.
// The default parser turns them into local-midnight Date objects, which shifts days across timezones.
// Matches `kysely-codegen --date-parser string`.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);
// date[] (e.g. limitation_calcs.reminders_at) the same way: '{2027-01-01,2027-01-09}' → strings.
const DATE_ARRAY_OID = 1182 as Parameters<typeof pg.types.setTypeParser>[0];
pg.types.setTypeParser(DATE_ARRAY_OID, (value: string) =>
  value === '{}' ? [] : value.slice(1, -1).split(','),
);

// int8 (bigint, COUNT(*)) and numeric (money) stay strings to avoid precision loss.
// Cast in SQL (`count(*)::int`) where a number is wanted.

const SLOW_QUERY_MS = 500;

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: env.DB_POOL_MAX,
  application_name: 'advocatesos',
  // Sessions run in UTC so now()/date math is unambiguous; IST conversion happens in app code.
  options: '-c TimeZone=UTC',
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => logger.error({ err }, 'idle postgres client error'));

export const db = new Kysely<DB>({
  dialect: new PostgresDialect({ pool }),
  log(event) {
    // Never log parameters: they can contain OTP hashes, tokens and personal data.
    if (event.level === 'error') {
      logger.error(
        { err: event.error, sql: event.query.sql, durationMs: event.queryDurationMillis },
        'query failed',
      );
    } else if (event.queryDurationMillis >= SLOW_QUERY_MS) {
      logger.warn({ sql: event.query.sql, durationMs: event.queryDurationMillis }, 'slow query');
    }
  },
});

export type Database = Kysely<DB>;
