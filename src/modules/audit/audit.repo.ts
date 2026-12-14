import { sql } from 'kysely';
import type { Json } from '../../db/types.js';
import type { Executor } from '../auth/auth.repo.js';

export interface AuditEntry {
  actorType: 'user' | 'admin' | 'system';
  actorId: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  ip?: string | null;
  meta?: Record<string, unknown>;
}

/** Writes audit_logs rows. Call inside the transaction that makes the change. */
export async function insertAudit(db: Executor, ...entries: AuditEntry[]): Promise<void> {
  if (entries.length === 0) return;
  await db
    .insertInto('audit_logs')
    .values(
      entries.map((e) => ({
        actor_type: e.actorType,
        actor_id: e.actorId,
        action: e.action,
        target_type: e.targetType,
        target_id: e.targetId,
        ip: e.ip ?? null,
        meta: JSON.stringify(e.meta ?? {}) as unknown as Json,
      })),
    )
    .execute();
}

export interface AuditFilter {
  actorType?: string;
  actorId?: string;
  action?: string;
  targetType?: string;
  targetId?: string;
  /** Keyset cursor: created_at as a microsecond ISO string (see `cursor_at`). */
  before?: { createdAt: string; id: string };
  limit: number;
}

/** Newest first, keyset on (created_at, id). Fetches limit + 1 to tell if there is another page. */
export async function listAudit(db: Executor, f: AuditFilter) {
  let q = db
    .selectFrom('audit_logs')
    .select([
      'id',
      'actor_type',
      'actor_id',
      'action',
      'target_type',
      'target_id',
      'ip',
      'meta',
      'created_at',
    ])
    .select(
      sql<string>`to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
        'cursor_at',
      ),
    );
  if (f.actorType) q = q.where('actor_type', '=', f.actorType);
  if (f.actorId) q = q.where('actor_id', '=', f.actorId);
  if (f.action) q = q.where('action', '=', f.action);
  if (f.targetType) q = q.where('target_type', '=', f.targetType);
  if (f.targetId) q = q.where('target_id', '=', f.targetId);
  if (f.before) {
    const { createdAt, id } = f.before;
    q = q.where(sql<boolean>`(created_at, id) < (${createdAt}::timestamptz, ${id}::uuid)`);
  }
  return q
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(f.limit + 1)
    .execute();
}
