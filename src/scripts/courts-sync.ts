// Must stay the first import: loads the project .env before config/env.ts is evaluated.
import './load-env.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { env } from '../config/env.js';
import { db } from '../db/kysely.js';
import { withLock } from '../jobs/lock.js';
import { redis } from '../lib/redis.js';
import { courtSyncProvider } from '../modules/courts/sync/run.js';
import { runCourtSync, type StateReport } from '../modules/courts/sync/sync.js';

/**
 * Court-structure sync from eCourtsIndia (free court-structure endpoints only).
 *   npm run courts:sync -- [--dry-run | --apply] [--state=MH,GA] [--from-cache]
 * Production: node dist/scripts/courts-sync.js …   Default is --dry-run (writes nothing).
 * The report is printed and saved to <COURTS_SYNC_CACHE_DIR>/../courts-sync-report-<time>.json.
 */
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const value = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const known = /^--(dry-run|apply|from-cache|state=[A-Za-z,]+)$/;
const bad = args.filter((a) => !known.test(a));

const line = (r: StateReport) =>
  [
    r.state.padEnd(42),
    String(r.sourceComplexes).padStart(5),
    String(r.courts).padStart(6),
    String(r.new).padStart(5),
    String(r.updated).padStart(5),
    String(r.unchanged).padStart(5),
    String(r.matched).padStart(5),
    String(r.skipped).padStart(5),
    String(r.deactivationCandidates.length).padStart(5),
    r.error ? `  ERROR ${r.error}` : '',
  ].join(' ');

async function main() {
  if (bad.length || (flag('apply') && flag('dry-run'))) {
    console.error(`Unknown or conflicting options: ${bad.join(' ')}`);
    process.exitCode = 2;
    return;
  }
  const apply = flag('apply');
  const fromCache = flag('from-cache');
  const provider = courtSyncProvider({ fromCache });
  console.log(
    `courts sync: ${apply ? 'APPLY' : 'dry run (nothing is written)'}, source ${fromCache ? 'cache' : 'eCourtsIndia'}`,
  );
  console.log(
    `${'state'.padEnd(42)} ${'src'.padStart(5)} ${'courts'.padStart(6)} ${'new'.padStart(5)} ${'upd'.padStart(5)} ${'same'.padStart(5)} ${'match'.padStart(5)} ${'skip'.padStart(5)} ${'deact'.padStart(5)}`,
  );
  const run = () =>
    runCourtSync({
      provider,
      apply,
      countMisses: !fromCache,
      states: value('state')?.split(',').filter(Boolean),
      onState: (r) => console.log(line(r)),
    });
  let report;
  if (apply) {
    const locked = await withLock('job:courts.sync', 30 * 60_000, run);
    if (!locked.ran) throw new Error(`another courts sync is running (${locked.reason})`);
    report = locked.value;
  } else report = await run();
  provider.finish();

  const t = report.totals;
  console.log(
    `TOTAL source ${t.sourceComplexes}, courts ${t.courts}, new ${t.new}, updated ${t.updated}, unchanged ${t.unchanged}, matched ${t.matched}, skipped ${t.skipped}, deactivation candidates ${t.deactivationCandidates}, deactivated ${t.deactivated}, failed states ${t.failedStates}`,
  );
  const dir = join(env.COURTS_SYNC_CACHE_DIR, '..');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `courts-sync-report-${report.startedAt.replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(`report: ${file}`);
  const m = report.matching;
  console.log(
    `existing courts: matched ${m.matched.length}, unmatched ${m.unmatched.length} (left untouched), in use by users ${m.usedByUsers.length}`,
  );
  if (report.missingParents.length)
    console.log(`no High Court found for: ${report.missingParents.join('; ')}`);
  if (t.failedStates) process.exitCode = 1;
}

main()
  .catch((err: unknown) => {
    console.error(`courts sync failed: ${(err as Error).message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.destroy();
    redis.disconnect();
  });
