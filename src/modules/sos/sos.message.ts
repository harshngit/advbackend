import { db } from '../../db/kysely.js';
import { encrypt } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import type { Executor } from '../auth/auth.repo.js';
import { assertOwnFile, releaseFile } from '../files/files.service.js';
import { notify } from '../notifications/notify.js';
import { acceptedResponders, addEvent, incidentFor, isOpen, loadIncident } from './sos.core.js';
import { messageMeta, messageView } from './sos.message-view.js';
import { emitTo, userRoom } from './sos.realtime.js';
import type { SosMessageBody } from './sos.schemas.js';

/**
 * The SOS message: one text (1–500 characters) and/or one audio note (no time limit, SOS_AUDIO_MAX_MB, default 25 MB) from the person
 * who raised the SOS, set at create or any time while it is open; a new one replaces the old.
 *
 * Who sees the content: the requester and advocates who ACCEPTED (like the exact location).
 * Everyone else (alerted advocates before accept, trusted contacts, admins) sees only hasMessage
 * and messageType. The text is encrypted like the note; the audio is an encrypted file served by a
 * 5-minute link. Never in a push, a log line, an event or an audit row.
 */

/** Checks the body and returns the columns to store (the audio must be the caller's sos_audio). */
export async function messageColumns(userId: string, b: SosMessageBody) {
  if (b.fileId) await assertOwnFile(userId, b.fileId, 'sos_audio', 'fileId');
  return {
    message_text_enc: b.text ? encrypt(b.text) : null,
    message_audio_file_id: b.fileId ?? null,
    message_updated_at: new Date(),
  };
}

/** Drops the old audio file when the message no longer points at it. */
async function releaseOld(trx: Executor, oldFileId: string | null, newFileId: string | null) {
  if (oldFileId && oldFileId !== newFileId) await releaseFile(trx, oldFileId);
}

/** POST /v1/sos/:id/message: set or replace the message while the SOS is open (requester only). */
export async function setMessage(userId: string, id: string, b: SosMessageBody) {
  const { incident } = await incidentFor(userId, id, ['requester']);
  if (!isOpen(incident.status)) {
    throw AppError.conflict('SOS_STATE_CONFLICT', 'This SOS has ended.');
  }
  const columns = await messageColumns(userId, b);
  await db.transaction().execute(async (trx) => {
    const before = await trx
      .selectFrom('sos_incidents')
      .select(['status', 'message_audio_file_id'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (!isOpen(before.status)) {
      throw AppError.conflict('SOS_STATE_CONFLICT', 'This SOS has ended.');
    }
    await trx
      .updateTable('sos_incidents')
      .set({ ...columns, last_activity_at: new Date() })
      .where('id', '=', id)
      .execute();
    await releaseOld(trx, before.message_audio_file_id, columns.message_audio_file_id);
    // The event says only that it changed: never the content.
    await addEvent(trx, id, 'message_set', userId, messageMeta(columns));
  });
  const i = (await loadIncident(db, id))!;
  const view = await messageView(i);
  const responders = (await acceptedResponders(id)).map((r) => r.advocate_id);
  if (responders.length > 0) {
    emitTo(responders.map(userRoom), 'sos:message', { incidentId: id, message: view });
    await notify('sos.message', {
      recipients: responders,
      data: { incidentId: id },
    });
  }
  return view;
}

/** GET /v1/sos/:id/message: the requester and accepted responders; everyone else 404. */
export async function getMessage(userId: string, id: string) {
  const { incident } = await incidentFor(userId, id, ['requester', 'responder']);
  return messageView(incident);
}
