// Must stay the first import: loads the project .env before config/env.ts is evaluated.
import './load-env.js';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { db } from '../db/kysely.js';
import { hashPassword } from '../lib/password.js';
import { normaliseIndianMobile } from '../lib/phone.js';
import { redis } from '../lib/redis.js';
import * as repo from '../modules/auth/auth.repo.js';

/**
 * Creates a TEST account (QA on production; docs/TEST_ACCOUNTS.md). This script is the only way to
 * set users.is_test_account: no API route can. A test account is matched only with other test
 * accounts and never gets starting credits.
 *
 *   npm run test-account:create -- --email qa1@example.com --name "QA Advocate One" \
 *     --phone 9000000001 --role advocate
 *   node dist/scripts/test-account-create.js --email … --name … --phone … --role client|advocate
 *
 * Prints a one-time password ONCE (to this terminal only; it is never logged or stored in clear).
 * Sign in with POST /v1/auth/login, then change it in the app if you like.
 */
const args = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  name: z.string().trim().min(2).max(100),
  phone: z
    .string()
    .transform((v) => normaliseIndianMobile(v))
    .pipe(z.string({ invalid_type_error: 'a 10-digit Indian mobile number' })),
  role: z.enum(['client', 'advocate']),
});

export async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      email: { type: 'string' },
      name: { type: 'string' },
      phone: { type: 'string' },
      role: { type: 'string' },
    },
    strict: true,
  });
  const parsed = args.safeParse(values);
  if (!parsed.success) {
    process.stderr.write(
      'Usage: test-account-create --email <email> --name "<name>" --phone <10 digits> --role client|advocate\n' +
        parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}\n`).join(''),
    );
    return 2;
  }
  const a = parsed.data;
  if (await repo.findUserByEmail(db, a.email)) {
    process.stderr.write('EMAIL_IN_USE: an account with this email already exists.\n');
    return 1;
  }
  if (await repo.findUserByPhone(db, a.phone)) {
    process.stderr.write('PHONE_IN_USE: an account with this phone number already exists.\n');
    return 1;
  }
  const password = `Qa1!${randomBytes(18).toString('base64url')}`;
  const passwordHash = await hashPassword(password);
  const id = await db.transaction().execute(async (trx) => {
    const userId = await repo.insertUser(trx, {
      role: a.role,
      fullName: a.name,
      email: a.email,
      phoneE164: a.phone,
      passwordHash,
      isTestAccount: true,
    });
    await repo.upsertIdentity(trx, {
      userId,
      provider: 'email',
      providerUid: a.email,
      email: a.email,
    });
    await repo.upsertIdentity(trx, {
      userId,
      provider: 'phone',
      providerUid: a.phone,
      email: null,
    });
    await repo.createAccountScaffolding(trx, userId, a.role);
    return userId;
  });
  process.stdout.write(
    [
      `Test account created: ${a.email} (${a.role}), id ${id}`,
      `Password (shown once): ${password}`,
      'Sign in with POST /v1/auth/login { identifier, password, device }.',
      '',
    ].join('\n'),
  );
  return 0;
}

const isEntry = process.argv[1] && /test-account-create\.(ts|js)$/.test(process.argv[1]);
if (isEntry) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(`test-account-create failed: ${(err as Error).message}\n`);
      process.exitCode = 1;
    })
    .finally(async () => {
      await db.destroy();
      redis.disconnect();
    });
}
