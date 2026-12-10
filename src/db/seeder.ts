import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import type { MigrationLog } from './migrator.js';

/**
 * Runs every db/seeds/*.sql file in lexical order, each in its own transaction, on every invocation.
 * Seed files must therefore be idempotent (INSERT ... ON CONFLICT DO UPDATE / DO NOTHING).
 */

export const SEEDS_DIR = path.resolve(process.cwd(), 'db', 'seeds');

export async function runSeeds(
  connectionString: string,
  options: { dir?: string; log?: MigrationLog } = {},
): Promise<string[]> {
  const dir = options.dir ?? SEEDS_DIR;
  const log = options.log ?? { info: () => {}, warn: () => {} };

  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') files = [];
    else throw err;
  }
  if (files.length === 0) {
    log.warn(`No seed files found in ${dir}`);
    return [];
  }

  const client = new pg.Client({ connectionString, application_name: 'advocatesos-seeder' });
  await client.connect();
  try {
    for (const file of files) {
      log.info(`Seeding ${file}`);
      const sql = await readFile(path.join(dir, file), 'utf8');
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw new Error(`Seed ${file} failed: ${(err as Error).message}`, { cause: err });
      }
    }
  } finally {
    await client.end();
  }
  log.info(`Ran ${files.length} seed file(s)`);
  return files;
}
