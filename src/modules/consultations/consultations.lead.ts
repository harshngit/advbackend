import { isBlockedEitherWay } from '../../lib/blocks.js';
import { publish } from '../../realtime/publish.js';
import type { Executor } from '../auth/auth.repo.js';
import { systemMessage } from '../chat/chat.threads.js';
import { notify } from '../notifications/notify.js';
import { cancelReminders } from '../reminders/reminders.service.js';
import * as repo from './consultations.repo.js';
import type { ConsultationStatus } from './consultations.schemas.js';

/**
 * Lead → consultation request (Module 15 polish): closing or deleting a lead also ends the
 * client's live request. Kept apart from consultations.service.ts, which imports the leads module.
 */

export const clearReschedule = {
  reschedule_starts_at: null,
  reschedule_duration_min: null,
  reschedule_mode: null,
  reschedule_place: null,
  reschedule_by: null,
  reschedule_at: null,
} as const;

/** Realtime: both sides refetch; the advocate's badges change. Ids only. */
export function changed(
  id: string,
  clientId: string,
  advocateId: string,
  status: ConsultationStatus,
) {
  const data = { consultationId: id, status };
  publish(`user:${clientId}`, 'consultation:updated', data);
  publish(`user:${advocateId}`, 'consultation:updated', data);
  publish(`user:${advocateId}`, 'me:changed', { fields: ['counts'] });
}

export interface EndedRequest {
  id: string;
  clientId: string;
  advocateId: string;
  status: 'declined' | 'cancelled';
  /** Blocked either way: the request still ends, but the client is not pushed (they get 404). */
  push: boolean;
}

/**
 * Ends the lead's live request for the advocate: pending / proposed → declined, booked → cancelled
 * (the client's reminders go; the caller removes the diary appointment). Nothing to end → null:
 * no request, already ended, past expiresAt (the expiry job ends it), or a booked time that has
 * already started (it can't be cancelled; the advocate marks it completed or no-show).
 * The caller passes the row it locked BEFORE the lead (same order as consultations.service.ts).
 */
export async function endForLead(
  trx: Executor,
  row: repo.RequestRow | undefined,
): Promise<EndedRequest | null> {
  if (!row) return null;
  const now = new Date();
  let status: EndedRequest['status'];
  if (row.status === 'pending' || row.status === 'proposed') {
    if (row.expires_at && new Date(row.expires_at) <= now) return null;
    status = 'declined';
    await repo.updateRequest(trx, row.id, {
      status,
      responded_at: now,
      expires_at: null,
      ended_at: now,
      ended_by: 'advocate',
    });
  } else if (row.status === 'accepted') {
    if (row.starts_at && new Date(row.starts_at) <= now) return null;
    status = 'cancelled';
    await repo.updateRequest(trx, row.id, {
      status,
      ...clearReschedule,
      ended_at: now,
      ended_by: 'advocate',
    });
    await cancelReminders(trx, 'consultation', row.id);
    if (row.chat_thread_id) await systemMessage(trx, row.chat_thread_id, 'Consultation cancelled');
  } else {
    return null;
  }
  return {
    id: row.id,
    clientId: row.client_id,
    advocateId: row.advocate_id,
    status,
    push: !(await isBlockedEitherWay(trx, row.client_id, row.advocate_id)),
  };
}

/** After commit: the usual push to the client (no reason in it) and both apps refetch. */
export async function announceEnded(ended: EndedRequest | null): Promise<void> {
  if (!ended) return;
  if (ended.push) {
    const event = ended.status === 'declined' ? 'consultation.declined' : 'consultation.cancelled';
    await notify(event, {
      recipients: [ended.clientId],
      data: { consultationId: ended.id },
      dedupeKey: `${event}:${ended.id}`,
    });
  }
  changed(ended.id, ended.clientId, ended.advocateId, ended.status);
}
