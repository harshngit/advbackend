import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../src/db/migrator.js';
import { TEST_DATABASE_URL } from './test-env.js';

/**
 * Deploys run `migrate:prod` on every push. Migrations from 008 on must be safe to run again
 * (IF NOT EXISTS, guarded constraints, ON CONFLICT DO NOTHING backfills). This applies them all to
 * an empty scratch database, then runs each of those files a second time.
 */
const SCRATCH_DB = 'advocatesos_rerun_test';
const FIRST_RERUNNABLE = '008';
const DIR = path.resolve('db/migrations');
const scratchUrl = (() => {
  const url = new URL(TEST_DATABASE_URL);
  url.pathname = `/${SCRATCH_DB}`;
  return url.toString();
})();

async function exec(url: string, text: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(text);
  } finally {
    await client.end();
  }
}

describe('migrations 008+ run twice cleanly', () => {
  beforeAll(async () => {
    await exec(TEST_DATABASE_URL, `DROP DATABASE IF EXISTS ${SCRATCH_DB}`);
    await exec(TEST_DATABASE_URL, `CREATE DATABASE ${SCRATCH_DB}`);
  });
  afterAll(async () => {
    await exec(TEST_DATABASE_URL, `DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE)`);
  });

  it('on an empty database', { timeout: 180_000 }, async () => {
    await runMigrations(scratchUrl);
    const files = (await readdir(DIR))
      .filter((f) => f.endsWith('.sql') && f >= FIRST_RERUNNABLE)
      .sort();
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      await expect(
        exec(scratchUrl, await readFile(path.join(DIR, f), 'utf8')),
        f,
      ).resolves.toBeUndefined();
    }
  });
});
