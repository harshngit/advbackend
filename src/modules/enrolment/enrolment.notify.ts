import { notifyVerificationSubmitted } from '../notifications/admin-notify.js';
import { notify } from '../notifications/notify.js';
import { publish } from '../../realtime/publish.js';

/**
 * Verification / advocate-status notifications (spec-v1 §6.3, §6.4, §11) through notify():
 *   submitted   → admin console list: every active verifier + super (admin_notifications)
 *   in_review   → advocate, in-app only
 *   approved    → advocate, push + in-app
 *   rejected    → advocate, push + in-app (never the reason: the app loads it over REST)
 *   suspended / reinstated → advocate, push + in-app
 * Email for these is listed in the catalog but disabled until an email provider is built.
 */
export type VerificationEvent =
  | 'verification.submitted'
  | 'verification.in_review'
  | 'verification.approved'
  | 'verification.rejected'
  | 'advocate.suspended'
  | 'advocate.reinstated';

export const verificationNotifier = {
  notify(event: VerificationEvent, advocateId: string, meta: Record<string, unknown> = {}): void {
    const submissionId = typeof meta.submissionId === 'string' ? meta.submissionId : undefined;
    if (event === 'verification.submitted' && submissionId) {
      void notifyVerificationSubmitted(advocateId, submissionId);
    }
    // Realtime: the app refetches GET /v1/me (advocate status changed).
    publish(`user:${advocateId}`, 'me:changed', { fields: ['advocateStatus'] });
    void notify(event, {
      recipients: event === 'verification.submitted' ? [] : [advocateId],
      data: { advocateId, submissionId },
      // One per submission and decision; suspend / reinstate can repeat, so no key.
      dedupeKey: submissionId ? `${event}:${submissionId}` : undefined,
    });
  },
};
