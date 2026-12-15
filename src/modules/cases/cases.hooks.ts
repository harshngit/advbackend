import type { Executor } from '../auth/auth.repo.js';

/**
 * Extension points for Module 7 (diary reminders), called inside the transaction of the change.
 * No-ops in Module 6. Module 7 fills them in with the reminders API (plans/00-architecture.md §3.1):
 * hearing reminders (evening before + 1 h before), cancelled when a case is deleted and set again
 * on restore. Keep them cheap: they run on every hearing write.
 */
export interface HearingChange {
  hearingId: string;
  caseId: string;
  advocateId: string;
  change: 'created' | 'updated' | 'deleted';
}

export const caseHooks = {
  async onHearingChanged(_trx: Executor, _change: HearingChange): Promise<void> {
    // Module 7: set or cancel this hearing's reminders.
  },
  async onCaseDeleted(_trx: Executor, _caseId: string): Promise<void> {
    // Module 7: cancel reminders of every hearing of the case.
  },
  async onCaseRestored(_trx: Executor, _caseId: string): Promise<void> {
    // Module 7: set reminders again for the case's future hearings.
  },
};
