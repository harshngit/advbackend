import type { Executor } from '../auth/auth.repo.js';
import { cancelReminders } from '../reminders/reminders.service.js';
import {
  syncCaseHearingReminders,
  syncCaseReminders,
  syncHearingReminders,
} from '../reminders/reminders.sync.js';

/**
 * Called inside the transaction of the change (Module 7, plans/07-diary.md §3). They keep the
 * reminders table in step: hearing reminders (19:00 IST the day before + 08:00 IST on the day)
 * and the reminders of diary events linked to the case. Keep them cheap: they run on every write.
 */
export interface HearingChange {
  hearingId: string;
  caseId: string;
  advocateId: string;
  change: 'created' | 'updated' | 'deleted';
}

export const caseHooks = {
  async onHearingChanged(trx: Executor, change: HearingChange): Promise<void> {
    if (change.change === 'deleted') {
      await cancelReminders(trx, 'hearing', change.hearingId);
      return;
    }
    await syncHearingReminders(trx, change.hearingId);
  },
  /** After deleted_at is set: cancels hearing + linked diary event reminders. */
  async onCaseDeleted(trx: Executor, caseId: string): Promise<void> {
    await syncCaseReminders(trx, caseId);
  },
  /** After deleted_at is cleared: sets them again (future ones only). */
  async onCaseRestored(trx: Executor, caseId: string): Promise<void> {
    await syncCaseReminders(trx, caseId);
  },
  /** After `disposed` flips: hearing reminders cancelled / set again; diary events are kept. */
  async onCaseDisposedChanged(trx: Executor, caseId: string): Promise<void> {
    await syncCaseHearingReminders(trx, caseId);
  },
};
