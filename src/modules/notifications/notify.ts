import { logger } from '../../lib/logger.js';
import { NOTIFICATION_EVENTS, type NotificationEvent } from './notify.catalog.js';

/**
 * Ids only: never put names, phone numbers or message text in a payload while it is logged.
 * `recipients` are user ids when the receiver has an account.
 */
export interface NotifyPayload {
  recipients?: string[];
  [key: string]: unknown;
}

/**
 * The one entry point for notifications (plans/00-architecture.md §3.2).
 * LOG ONLY until Module 9: no `notifications` rows are written yet, because GET /v1/me counts them
 * and there is no route to read or clear them. Events emitted before Module 9 are not delivered.
 * Never throws: a notification must not break the request that caused it.
 */
export function notify(event: NotificationEvent, payload: NotifyPayload): void {
  try {
    const spec = NOTIFICATION_EVENTS[event];
    logger.info(
      { event, channels: spec.channels, priority: spec.priority, ...payload },
      'notification event (not delivered until Module 9)',
    );
  } catch {
    // logging must never fail the caller
  }
}
