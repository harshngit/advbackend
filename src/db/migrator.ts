import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';

/**
 * Applies db/migrations/NNN_name.sql files in lexical order, once each, tracked in schema_migrations.
 *
 * - Each file runs in its own transaction unless its first lines contain `-- migrate:no-transaction`
 *   (needed for e.g. CREATE INDEX CONCURRENTLY).
 * - Applied files are checksummed; editing one afterwards is an error. Write a new migration instead.
 * - A Postgres advisory lock prevents two processes (e.g. two api containers) migrating at once.
 */

export const MIGRATIONS_DIR = path.resolve(process.cwd(), 'db', 'migrations');

const MIGRATION_FILE = /^\d+_[\w.-]+\.sql$/;
const NO_TRANSACTION = /^\s*--\s*migrate:no-transaction\b/m;
const ADVISORY_LOCK_KEY = 74_210_001;

export interface MigrationLog {
  info(message: string): void;
  warn(message: string): void;
}

export interface MigrationStatus {
  applied: { filename: string; appliedAt: Date }[];
  pending: string[];
  missing: string[];
}

interface FileMigration {
  filename: string;
  sql: string;
  checksum: string;
}

const silentLog: MigrationLog = { info: () => {}, warn: () => {} };

async function readMigrationFiles(dir: string): Promise<FileMigration[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const files = entries.filter((f) => MIGRATION_FILE.test(f)).sort();
  return Promise.all(
    files.map(async (filename) => {
      const sql = await readFile(path.join(dir, filename), 'utf8');
      return { filename, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    }),
  );
}

async function ensureTable(client: pg.Client): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   text PRIMARY KEY,
      checksum   text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

async function loadApplied(client: pg.Client) {
  const { rows } = await client.query<{ filename: string; checksum: string; applied_at: Date }>(
    'SELECT filename, checksum, applied_at FROM schema_migrations ORDER BY filename',
  );
  return new Map(rows.map((r) => [r.filename, r]));
}

async function withClient<T>(
  connectionString: string,
  fn: (c: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({ connectionString, application_name: 'advocatesos-migrator' });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

export async function runMigrations(
  connectionString: string,
  options: { dir?: string; log?: MigrationLog } = {},
): Promise<string[]> {
  const dir = options.dir ?? MIGRATIONS_DIR;
  const log = options.log ?? silentLog;
  const files = await readMigrationFiles(dir);

  return withClient(connectionString, async (client) => {
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);
    try {
      await ensureTable(client);
      const applied = await loadApplied(client);

      for (const file of files) {
        const previous = applied.get(file.filename);
        if (previous && previous.checksum !== file.checksum) {
          throw new Error(
            `Migration ${file.filename} was modified after it was applied. ` +
              'Revert the edit and add a new migration file instead.',
          );
        }
      }
      for (const name of applied.keys()) {
        if (!files.some((f) => f.filename === name)) {
          log.warn(`Applied migration ${name} is missing from ${dir}`);
        }
      }

      const pending = files.filter((f) => !applied.has(f.filename));
      if (pending.length === 0) {
        log.info('Database is up to date');
        return [];
      }

      for (const file of pending) {
        const transactional = !NO_TRANSACTION.test(file.sql);
        log.info(`Applying ${file.filename}${transactional ? '' : ' (no transaction)'}`);
        try {
          if (transactional) await client.query('BEGIN');
          await client.query(file.sql);
          await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [
            file.filename,
            file.checksum,
          ]);
          if (transactional) await client.query('COMMIT');
        } catch (err) {
          if (transactional) await client.query('ROLLBACK').catch(() => {});
          throw new Error(`Migration ${file.filename} failed: ${(err as Error).message}`, {
            cause: err,
          });
        }
      }
      log.info(`Applied ${pending.length} migration(s)`);
      return pending.map((f) => f.filename);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]).catch(() => {});
    }
  });
}

export async function getMigrationStatus(
  connectionString: string,
  options: { dir?: string } = {},
): Promise<MigrationStatus> {
  const files = await readMigrationFiles(options.dir ?? MIGRATIONS_DIR);
  return withClient(connectionString, async (client) => {
    await ensureTable(client);
    const applied = await loadApplied(client);
    return {
      applied: [...applied.values()].map((r) => ({
        filename: r.filename,
        appliedAt: r.applied_at,
      })),
      pending: files.filter((f) => !applied.has(f.filename)).map((f) => f.filename),
      missing: [...applied.keys()].filter((name) => !files.some((f) => f.filename === name)),
    };
  });
}
