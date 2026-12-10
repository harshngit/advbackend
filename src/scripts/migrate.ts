import dotenv from 'dotenv';
import { getMigrationStatus, runMigrations } from '../db/migrator.js';

// Only DATABASE_URL is needed, so this deliberately skips the full env validation in config/env.ts.
dotenv.config({ quiet: true });

const log = {
  info: (m: string) => console.log(`[migrate] ${m}`),
  warn: (m: string) => console.warn(`[migrate] WARN ${m}`),
};

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');

  if (process.argv.includes('--status')) {
    const status = await getMigrationStatus(url);
    for (const m of status.applied)
      log.info(`applied  ${m.filename}  (${m.appliedAt.toISOString()})`);
    for (const f of status.pending) log.info(`pending  ${f}`);
    for (const f of status.missing) log.warn(`missing  ${f} (applied but file not found)`);
    if (status.applied.length + status.pending.length === 0) log.info('no migrations found');
    return;
  }

  await runMigrations(url, { log });
}

main().catch((err: Error) => {
  console.error(`[migrate] ${err.message}`);
  process.exit(1);
});
