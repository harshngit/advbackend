// Must stay the first import: loads the project .env before config/env.ts is evaluated.
import './load-env.js';
import { parseArgs } from 'node:util';
import { db } from '../db/kysely.js';
import { AppError } from '../lib/errors.js';
import { redis } from '../lib/redis.js';
import { createAdminBody } from '../modules/admin-auth/admin-auth.schemas.js';
import { createAdmin } from '../modules/admin-auth/admin-auth.service.js';

/**
 * Creates an admin account (the first super admin can only be made this way).
 *
 *   npm run admin:create -- --email ops@example.com --name "Ops Lead" --roles super
 *   node dist/scripts/admin-create.js --email ops@example.com --name "Ops Lead" --roles verifier,super
 *
 * Prints a one-time temporary password ONCE (to this terminal only; it is never logged or stored
 * in clear). The admin signs in, sets up two-step verification, then changes the password.
 */
export async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      email: { type: 'string' },
      name: { type: 'string' },
      roles: { type: 'string' },
    },
    strict: true,
  });
  const parsed = createAdminBody.safeParse({
    email: values.email,
    name: values.name,
    roles: (values.roles ?? '')
      .split(',')
      .map((r) => r.trim())
      .filter(Boolean),
  });
  if (!parsed.success) {
    process.stderr.write(
      'Usage: admin-create --email <email> --name "<name>" --roles <verifier|moderator|super>[,...]\n' +
        parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}\n`).join(''),
    );
    return 2;
  }
  try {
    const { admin, temporaryPassword } = await createAdmin(parsed.data, {
      adminId: null,
      ip: null,
    });
    process.stdout.write(
      [
        `Admin created: ${admin.email} (${admin.roles.join(', ')}), id ${admin.id}`,
        `Temporary password (shown once): ${temporaryPassword}`,
        'Next: sign in at POST /v1/admin/auth/login, set up two-step verification, then change the password.',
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

const isEntry = process.argv[1] && /admin-create\.(ts|js)$/.test(process.argv[1]);
if (isEntry) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(`admin-create failed: ${(err as Error).message}\n`);
      process.exitCode = 1;
    })
    .finally(async () => {
      await db.destroy();
      redis.disconnect();
    });
}
