// Must stay the first import: loads the project .env before config/env.ts is evaluated.
import './load-env.js';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { db } from '../db/kysely.js';
import { AppError } from '../lib/errors.js';
import { redis } from '../lib/redis.js';
import { resetAdminPassword } from '../modules/admin-auth/admin-auth.service.js';

/**
 * Gives an admin a new one-time password (e.g. the password or the one-time password was lost).
 *
 *   npm run admin:reset-password -- --email ops@example.com
 *   node dist/scripts/admin-reset-password.js --email ops@example.com
 *
 * Ends all of the admin's sessions, clears a lockout, writes an `admin.password_reset` audit row
 * (actor: system) and prints the one-time password ONCE (to this terminal only; never logged or
 * stored in clear). The admin signs in with it, then changes the password.
 */
export async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: { email: { type: 'string' } },
    strict: true,
  });
  const email = z.string().trim().toLowerCase().email().safeParse(values.email);
  if (!email.success) {
    process.stderr.write('Usage: admin-reset-password --email <admin email>\n');
    return 2;
  }
  try {
    const { admin, temporaryPassword } = await resetAdminPassword(email.data);
    process.stdout.write(
      [
        `Password reset: ${admin.email} (${admin.roles.join(', ')}), id ${admin.id}. All sessions ended.`,
        `Temporary password (shown once): ${temporaryPassword}`,
        'Next: sign in at POST /v1/admin/auth/login, then change the password (POST /v1/admin/auth/password).',
        '',
      ].join('\n'),
    );
    return 0;
  } catch (err) {
    if (err instanceof AppError) {
      process.stderr.write(`${err.code}: ${err.message}\n`);
      return 1;
    }
    throw err;
  }
}

const isEntry = process.argv[1] && /admin-reset-password\.(ts|js)$/.test(process.argv[1]);
if (isEntry) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(`admin-reset-password failed: ${(err as Error).message}\n`);
      process.exitCode = 1;
    })
    .finally(async () => {
      await db.destroy();
      redis.disconnect();
    });
}
