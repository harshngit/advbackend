// Must stay the first import: loads the project .env before config/env.ts is evaluated.
import './load-env.js';
import { parseArgs } from 'node:util';
import { purgeTestAccount } from '../jobs/purge-accounts.js';
import { db } from '../db/kysely.js';
import { redis } from '../lib/redis.js';

/**
 * Deletes TEST accounts at once, with everything they own, exactly like the 30-day account purge
 * (docs/TEST_ACCOUNTS.md). Real accounts are never touched: only rows with is_test_account.
 *
 *   npm run test-account:delete -- --email qa1@example.com --email qa2@example.com          (list only)
 *   npm run test-account:delete -- --email qa1@example.com --yes                             (delete)
 *   node dist/scripts/test-account-delete.js --all --yes        (every test account)
 */
export async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      email: { type: 'string', multiple: true },
      all: { type: 'boolean' },
      yes: { type: 'boolean' },
    },
    strict: true,
  });
  const emails = (values.email ?? []).map((e) => e.trim().toLowerCase());
  if (!values.all && emails.length === 0) {
    process.stderr.write('Usage: test-account-delete (--email <email> ... | --all) [--yes]\n');
    return 2;
  }
  const rows = await db
    .selectFrom('users')
    .select(['id', 'email', 'role'])
    .where('is_test_account', '=', true)
    .$if(!values.all, (q) => q.where('email', 'in', emails))
    .orderBy('created_at')
    .execute();
  const found = new Set(rows.map((r) => r.email));
  for (const e of emails) {
    if (!found.has(e)) process.stdout.write(`skip ${e}: not a test account (or not found)\n`);
  }
  if (!values.yes) {
    for (const r of rows) process.stdout.write(`would delete ${r.email} (${r.role}) ${r.id}\n`);
    process.stdout.write(`${rows.length} test account(s). Add --yes to delete.\n`);
    return 0;
  }
  let failed = 0;
  for (const r of rows) {
    try {
      const ok = await purgeTestAccount(r.id);
      process.stdout.write(`${ok ? 'deleted' : 'skipped'} ${r.email} ${r.id}\n`);
    } catch (err) {
      failed += 1;
      process.stderr.write(`failed ${r.email} ${r.id}: ${(err as Error).message}\n`);
    }
  }
  return failed ? 1 : 0;
}

const isEntry = process.argv[1] && /test-account-delete\.(ts|js)$/.test(process.argv[1]);
if (isEntry) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(`test-account-delete failed: ${(err as Error).message}\n`);
      process.exitCode = 1;
    })
    .finally(async () => {
      await db.destroy();
      redis.disconnect();
    });
}
