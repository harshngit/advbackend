import { logger } from '../../lib/logger.js';

/**
 * Notification hooks for verification events (spec-v1 §6.3, §6.4, §11). Push, email and the
 * realtime gateway don't exist yet: each hook only writes a log line.
 *
 * TODO(notifications): submitted → alert ops (24 h SLA); approved → push + email "Welcome to the
 * Bar"; rejected → push with the reason; every change → realtime `{ fields: ["advocateStatus"] }` so
 * the app refetches GET /v1/me.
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
    logger.info({ event, advocateId, ...meta }, 'TODO(notifications): verification event not sent');
  },
};
