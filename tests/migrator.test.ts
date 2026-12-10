import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getMigrationStatus, runMigrations } from '../src/db/migrator.js';
import { TEST_DATABASE_URL } from './test-env.js';

/**
 * Runs the migrator against a throwaway database so it never touches the real test schema.
 */
const SCRATCH_DB = 'advocatesos_migrator_test';
const scratchUrl = (() => {
  const url = new URL(TEST_DATABASE_URL);
  url.pathname = `/${SCRATCH_DB}`;
  return url.toString();
})();

async function admin(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

async function query<T extends pg.QueryResultRow>(sql: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: scratchUrl });
  await client.connect();
  try {
    return (await client.query<T>(sql)).rows;
  } finally {
    await client.end();
  }
}

describe('migrator', () => {
  let dir: string;

  beforeAll(async () => {
    await admin(`DROP DATABASE IF EXISTS ${SCRATCH_DB}`);
    await admin(`CREATE DATABASE ${SCRATCH_DB}`);
    dir = await mkdtemp(path.join(tmpdir(), 'asos-migrations-'));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
    await admin(`DROP DATABASE IF EXISTS ${SCRATCH_DB}`);
  });

  it('applies pending files in order and records them', async () => {
    await writeFile(path.join(dir, '001_a.sql'), 'CREATE TABLE t (id int PRIMARY KEY);');
    await writeFile(path.join(dir, '002_b.sql'), 'INSERT INTO t VALUES (1);');
    await writeFile(path.join(dir, 'notes.txt'), 'ignored');

    expect(await runMigrations(scratchUrl, { dir })).toEqual(['001_a.sql', '002_b.sql']);
    expect(await query('SELECT id FROM t')).toEqual([{ id: 1 }]);
  });

  it('is a no-op when everything is applied', async () => {
    expect(await runMigrations(scratchUrl, { dir })).toEqual([]);
  });

  it('rolls back a failing migration and leaves it pending', async () => {
    await writeFile(
      path.join(dir, '003_bad.sql'),
      'INSERT INTO t VALUES (2); INSERT INTO missing_table VALUES (1);',
    );

    await expect(runMigrations(scratchUrl, { dir })).rejects.toThrow(/003_bad\.sql failed/);
    expect(await query('SELECT id FROM t ORDER BY id')).toEqual([{ id: 1 }]);
    expect((await getMigrationStatus(scratchUrl, { dir })).pending).toEqual(['003_bad.sql']);

    await rm(path.join(dir, '003_bad.sql'));
  });

  it('refuses to run when an applied file was edited', async () => {
    await writeFile(path.join(dir, '001_a.sql'), 'CREATE TABLE t (id bigint PRIMARY KEY);');

    await expect(runMigrations(scratchUrl, { dir })).rejects.toThrow(/was modified/);
  });
});
