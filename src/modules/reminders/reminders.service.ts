import { sql } from 'kysely';
import type { Executor } from '../auth/auth.repo.js';
import type { NotificationEvent } from '../notifications/notify.catalog.js';

/**
 * The one reminders store for every module (plans/00-architecture.md §3.1). The runner
 * (src/jobs/reminders.job.ts) sends due rows through notify(). Always call these inside the transaction of the
 * change that owns the reminders (hearing, diary event, limitation calc, …).
 */
export const REMINDER_SOURCES = [
  'hearing',
  'diary_event',
  'limitation_calc',
  'lead',
  'note',
  'consultation',
] as const;
export type ReminderSource = (typeof REMINDER_SOURCES)[number];

export interface ReminderInput {
  fireAt: Date;
  data?: Record<string, unknown>;
}

export interface SetRemindersArgs {
  userId: string;
  sourceType: ReminderSource;
  sourceId: string;
  type: NotificationEvent;
  reminders: ReminderInput[];
  now?: Date;
}

/**
 * Makes the source's pending reminders exactly `reminders` (past times dropped, same time once).
 * Pending rows no longer wanted are deleted. A row already sent / expired / failed at the same time
 * is left alone (never sent twice); a cancelled one at the same time becomes pending again.
 */
export async function setReminders(trx: Executor, args: SetRemindersArgs): Promise<void> {
  const now = (args.now ?? new Date()).getTime();
  const wanted = new Map<number, ReminderInput>();
  for (const r of args.reminders) {
    const t = r.fireAt.getTime();
    if (Number.isFinite(t) && t > now && !wanted.has(t)) wanted.set(t, r);
  }
  const keep = [...wanted.keys()].map((t) => new Date(t));

  let del = trx
    .deleteFrom('reminders')
    .where('source_type', '=', args.sourceType)
    .where('source_id', '=', args.sourceId)
    .where('status', '=', 'pending');
  if (keep.length > 0) del = del.where('fire_at', 'not in', keep);
  await del.execute();

  if (wanted.size === 0) return;
  await trx
    .insertInto('reminders')
    .values(
      [...wanted.values()].map((r) => ({
        user_id: args.userId,
        source_type: args.sourceType,
        source_id: args.sourceId,
        type: args.type,
        fire_at: r.fireAt,
        data: JSON.stringify(r.data ?? {}),
      })),
    )
    .onConflict((oc) =>
      oc
        .columns(['source_type', 'source_id', 'fire_at'])
        .doUpdateSet({
          status: 'pending',
          user_id: (eb) => eb.ref('excluded.user_id'),
          type: (eb) => eb.ref('excluded.type'),
          data: (eb) => eb.ref('excluded.data'),
          updated_at: sql`now()`,
        })
        .where((eb) =>
          eb.or([eb('reminders.status', '=', 'cancelled'), eb('reminders.status', '=', 'pending')]),
        ),
    )
    .execute();
}

/** Cancels the pending reminders of one or more sources (status → cancelled). */
export async function cancelReminders(
  trx: Executor,
  sourceType: ReminderSource,
  sourceIds: string | string[],
): Promise<void> {
  const ids = Array.isArray(sourceIds) ? sourceIds : [sourceIds];
  if (ids.length === 0) return;
  await trx
    .updateTable('reminders')
    .set({ status: 'cancelled', updated_at: sql`now()` })
    .where('source_type', '=', sourceType)
    .where('source_id', 'in', ids)
    .where('status', '=', 'pending')
    .execute();
}

/** Pending reminders of a source, earliest first (tests, API extras). */
export async function listPending(trx: Executor, sourceType: ReminderSource, sourceId: string) {
  return trx
    .selectFrom('reminders')
    .select(['id', 'type', 'fire_at', 'data', 'status'])
    .where('source_type', '=', sourceType)
    .where('source_id', '=', sourceId)
    .where('status', '=', 'pending')
    .orderBy('fire_at')
    .execute();
}
