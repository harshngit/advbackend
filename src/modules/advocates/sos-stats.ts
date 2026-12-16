import { sql } from 'kysely';
import type { Executor } from '../auth/auth.repo.js';

/** Responder states that count as "responded" (plans/00-architecture.md: stats.sosResponded). */
export const RESPONDED_STATUSES = ['accepted', 'on_the_way', 'reached'] as const;

/** stats.sosResponded per advocate: SOS incidents they accepted and did not withdraw from. Live. */
export async function countSosResponded(db: Executor, ids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>(ids.map((id) => [id, 0]));
  if (ids.length === 0) return out;
  const rows = await db
    .selectFrom('sos_responders')
    .select(['advocate_id', sql<string>`count(distinct incident_id)`.as('n')])
    .where('advocate_id', 'in', ids)
    .where('status', 'in', [...RESPONDED_STATUSES])
    .groupBy('advocate_id')
    .execute();
  for (const r of rows) out.set(r.advocate_id, Number(r.n));
  return out;
}
