import { sql } from 'kysely';
import type { Executor } from '../auth/auth.repo.js';

const ADMIN_COLUMNS = [
  'id',
  'email',
  'name',
  'roles',
  'password_hash',
  'mfa_secret',
  'mfa_enabled_at',
  'status',
  'failed_logins',
  'locked_until',
  'token_version',
  'last_login_at',
  'created_at',
] as const;

export type AdminRow = Awaited<ReturnType<typeof findAdminById>> & object;

export async function findAdminByEmail(db: Executor, email: string) {
  return db
    .selectFrom('admin_users')
    .select(ADMIN_COLUMNS)
    .where('email', '=', email)
    .executeTakeFirst();
}

export async function findAdminById(
  db: Executor,
  id: string,
  options: { forUpdate?: boolean } = {},
) {
  let q = db.selectFrom('admin_users').select(ADMIN_COLUMNS).where('id', '=', id);
  if (options.forUpdate) q = q.forUpdate();
  return q.executeTakeFirst();
}

export async function listAdmins(db: Executor) {
  return db.selectFrom('admin_users').select(ADMIN_COLUMNS).orderBy('created_at', 'asc').execute();
}

export async function insertAdmin(
  db: Executor,
  row: { email: string; name: string; roles: string[]; passwordHash: string },
) {
  return db
    .insertInto('admin_users')
    .values({ email: row.email, name: row.name, roles: row.roles, password_hash: row.passwordHash })
    .returning(ADMIN_COLUMNS)
    .executeTakeFirstOrThrow();
}

export async function updateAdmin(
  db: Executor,
  id: string,
  patch: Partial<{
    password_hash: string;
    mfa_secret: string | null;
    mfa_enabled_at: Date | null;
    status: string;
    roles: string[];
    failed_logins: number;
    locked_until: Date | null;
    last_login_at: Date;
  }>,
) {
  await db
    .updateTable('admin_users')
    .set({ ...patch, updated_at: new Date() })
    .where('id', '=', id)
    .execute();
}

/** Locks every active super admin row (FOR UPDATE) and returns their ids. */
export async function lockActiveSupers(db: Executor): Promise<string[]> {
  const rows = await db
    .selectFrom('admin_users')
    .select('id')
    .where('status', '=', 'active')
    .where(sql<boolean>`'super' = any(roles)`)
    .orderBy('id')
    .forUpdate()
    .execute();
  return rows.map((r) => r.id);
}

export async function bumpAdminTokenVersion(db: Executor, id: string) {
  await db
    .updateTable('admin_users')
    .set({ token_version: sql`token_version + 1`, updated_at: new Date() })
    .where('id', '=', id)
    .execute();
}

/** One failed password / code: count it, and lock the account when it reaches the limit. */
export async function registerFailure(
  db: Executor,
  id: string,
  maxFailures: number,
  lockMs: number,
) {
  const row = await db
    .updateTable('admin_users')
    .set({ failed_logins: sql`failed_logins + 1`, updated_at: new Date() })
    .where('id', '=', id)
    .returning('failed_logins')
    .executeTakeFirst();
  if (row && row.failed_logins >= maxFailures) {
    await db
      .updateTable('admin_users')
      .set({ failed_logins: 0, locked_until: new Date(Date.now() + lockMs) })
      .where('id', '=', id)
      .execute();
    return true;
  }
  return false;
}

// Sessions

export async function insertAdminSession(
  db: Executor,
  row: {
    id: string;
    adminId: string;
    refreshHash: string;
    expiresAt: Date;
    ip: string | null;
    userAgent: string | null;
  },
) {
  await db
    .insertInto('admin_sessions')
    .values({
      id: row.id,
      admin_id: row.adminId,
      refresh_hash: row.refreshHash,
      expires_at: row.expiresAt,
      ip: row.ip,
      user_agent: row.userAgent,
    })
    .execute();
}

export async function findAdminSession(db: Executor, id: string) {
  return db.selectFrom('admin_sessions').selectAll().where('id', '=', id).executeTakeFirst();
}

/** Swaps the refresh hash only if it is still the presented one (loses a race → false). */
export async function rotateAdminSession(
  db: Executor,
  id: string,
  oldHash: string,
  newHash: string,
) {
  const result = await db
    .updateTable('admin_sessions')
    .set({ refresh_hash: newHash, last_seen_at: new Date() })
    .where('id', '=', id)
    .where('refresh_hash', '=', oldHash)
    .where('revoked_at', 'is', null)
    .executeTakeFirst();
  return Number(result.numUpdatedRows) === 1;
}

export async function revokeAdminSessions(
  db: Executor,
  filter: { adminId: string; sessionId?: string },
  reason: string,
) {
  let q = db
    .updateTable('admin_sessions')
    .set({ revoked_at: new Date(), revoke_reason: reason })
    .where('admin_id', '=', filter.adminId)
    .where('revoked_at', 'is', null);
  if (filter.sessionId) q = q.where('id', '=', filter.sessionId);
  await q.execute();
}
