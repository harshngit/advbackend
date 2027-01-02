import { db } from '../../db/kysely.js';
import { encrypt } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import type { Executor } from '../auth/auth.repo.js';
import { assertOwnFile, releaseFile } from '../files/files.service.js';
import { notify } from '../notifications/notify.js';
import { LIVE_STATUSES } from '../../config/sos.js';
import { acceptedResponders, addEvent, incidentFor, isOpen, loadIncident } from './sos.core.js';
import { messageMeta, messageView, NO_MESSAGE, type MessageColumns } from './sos.message-view.js';
import { emitTo, userRoom } from './sos.realtime.js';
import type { SosMessageBody } from './sos.schemas.js';

/**
 * The SOS message from the person who raised the SOS, set at create or any time while it is open:
 *  - text (1–500 characters) and/or an audio note (sos_audio, no time limit): sending either one
 *    replaces both, as before;
 *  - photos (sos_image, up to 5, ≤ 15 MB each, GPS / device metadata blanked on upload): the list
 *    sent replaces the old one ([] removes them); or add / remove one at a time;
 *  - one video (sos_video, no time limit, ≤ SOS_VIDEO_MAX_MB) + its still image (sos_video_thumb):
 *    replaced when sent, null removes it.
 * Parts that are not sent stay as they are.
 *
 * Who sees the content: the requester, advocates who ACCEPTED (also after the SOS ended), and
 * advocates who were ALERTED and have not answered yet, while the SOS is live (so they can decide
 * before accepting). Declined / withdrawn advocates, alerted ones after the end, trusted contacts
 * and admins see only hasMessage, messageType, imageCount and hasVideo. The text is encrypted like the note; the files are
 * encrypted at rest and served by 5-minute links. Never in a push, a log line, an event or an
 * audit row.
 */

export const MAX_SOS_IMAGES = 5;

const fieldError = (path: string, message: string) =>
  AppError.validation([{ location: 'body', path, message, code: 'custom' }]);
const ended = () => AppError.conflict('SOS_STATE_CONFLICT', 'This SOS has ended.');

type Changes = Partial<MessageColumns>;

/** Checks the body against the current message and returns the columns to change. */
export async function messageColumns(
  userId: string,
  b: SosMessageBody,
  current: MessageColumns = NO_MESSAGE,
): Promise<Changes> {
  const out: Changes = { message_updated_at: new Date() };
  if (b.fileId && b.audioFileId && b.fileId !== b.audioFileId) {
    throw fieldError('audioFileId', 'Send the audio once: audioFileId (or the older fileId).');
  }
  const audio = b.audioFileId ?? b.fileId;
  if (b.text !== undefined || audio !== undefined) {
    if (audio)
      await assertOwnFile(userId, audio, 'sos_audio', b.audioFileId ? 'audioFileId' : 'fileId');
    out.message_text_enc = b.text ? encrypt(b.text) : null;
    out.message_audio_file_id = audio ?? null;
  }
  if (b.imageFileIds !== undefined) {
    if (new Set(b.imageFileIds).size !== b.imageFileIds.length) {
      throw fieldError('imageFileIds', 'Each photo once.');
    }
    for (const [k, id] of b.imageFileIds.entries()) {
      await assertOwnFile(userId, id, 'sos_image', `imageFileIds.${k}`);
    }
    out.message_image_file_ids = b.imageFileIds;
  }
  if (b.videoFileId !== undefined) {
    if (b.videoFileId) await assertOwnFile(userId, b.videoFileId, 'sos_video', 'videoFileId');
    out.message_video_file_id = b.videoFileId;
    if (b.videoFileId === null && b.videoThumbFileId) {
      throw fieldError('videoThumbFileId', 'A still image needs a video.');
    }
    // A new video drops the old still image unless a new one comes with it.
    if (b.videoThumbFileId === undefined && b.videoFileId !== current.message_video_file_id) {
      out.message_video_thumb_file_id = null;
    }
  }
  if (b.videoThumbFileId !== undefined) {
    const video = b.videoFileId !== undefined ? b.videoFileId : current.message_video_file_id;
    if (b.videoThumbFileId && !video) {
      throw fieldError('videoThumbFileId', 'Add the video first (videoFileId).');
    }
    if (b.videoThumbFileId) {
      await assertOwnFile(userId, b.videoThumbFileId, 'sos_video_thumb', 'videoThumbFileId');
    }
    out.message_video_thumb_file_id = b.videoThumbFileId;
  }
  return out;
}

const fileIdsOf = (m: MessageColumns) =>
  [
    m.message_audio_file_id,
    ...(m.message_image_file_ids ?? []),
    m.message_video_file_id,
    m.message_video_thumb_file_id,
  ].filter((x): x is string => x !== null);

/** Drops the files the message no longer points at. */
async function releaseDropped(trx: Executor, before: MessageColumns, after: MessageColumns) {
  const keep = new Set(fileIdsOf(after));
  for (const id of fileIdsOf(before)) if (!keep.has(id)) await releaseFile(trx, id);
}

const lockMessage = (trx: Executor, id: string) =>
  trx
    .selectFrom('sos_incidents')
    .select([
      'status',
      'message_text_enc',
      'message_audio_file_id',
      'message_image_file_ids',
      'message_video_file_id',
      'message_video_thumb_file_id',
      'message_updated_at',
    ])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirstOrThrow();

/** Writes the change, drops replaced files, records the (content-free) event. */
async function apply(
  userId: string,
  id: string,
  change: (before: MessageColumns) => Changes | Promise<Changes>,
) {
  await db.transaction().execute(async (trx) => {
    const before = await lockMessage(trx, id);
    if (!isOpen(before.status)) throw ended();
    const changes = await change(before);
    const after = { ...before, ...changes };
    await trx
      .updateTable('sos_incidents')
      .set({ ...changes, last_activity_at: new Date() })
      .where('id', '=', id)
      .execute();
    await releaseDropped(trx, before, after);
    // The event says only which parts there are: never the content.
    await addEvent(trx, id, 'message_set', userId, messageMeta(after));
  });
  return afterChange(id);
}

const isLive = (status: string) => (LIVE_STATUSES as readonly string[]).includes(status);

/** Advocates alerted for this SOS who have not answered yet (status notified). */
const pendingAlerted = (id: string) =>
  db
    .selectFrom('sos_responders')
    .select('advocate_id')
    .where('incident_id', '=', id)
    .where('status', '=', 'notified')
    .execute();

/**
 * The new message to the requester. Accepted responders get sos:message + a push (no content);
 * alerted advocates who have not answered yet (SOS live) get sos:message only, on their own room.
 */
async function afterChange(id: string) {
  const i = (await loadIncident(db, id))!;
  const view = await messageView(i);
  const responders = (await acceptedResponders(id)).map((r) => r.advocate_id);
  const pending = isLive(i.status) ? (await pendingAlerted(id)).map((r) => r.advocate_id) : [];
  const rooms = [...responders, ...pending].map(userRoom);
  if (rooms.length > 0) emitTo(rooms, 'sos:message', { incidentId: id, message: view });
  if (responders.length > 0) {
    await notify('sos.message', {
      recipients: responders,
      data: { incidentId: id },
    });
  }
  return view;
}

async function openOwnSos(userId: string, id: string) {
  const { incident } = await incidentFor(userId, id, ['requester']);
  if (!isOpen(incident.status)) throw ended();
  return incident;
}

/** POST /v1/sos/:id/message: set or replace parts of the message while the SOS is open. */
export async function setMessage(userId: string, id: string, b: SosMessageBody) {
  const incident = await openOwnSos(userId, id);
  const changes = await messageColumns(userId, b, incident);
  return apply(userId, id, (before) => {
    // A still image sent alone needs the video that is there now (checked again under the lock).
    const video =
      changes.message_video_file_id !== undefined
        ? changes.message_video_file_id
        : before.message_video_file_id;
    if (changes.message_video_thumb_file_id && !video) {
      throw fieldError('videoThumbFileId', 'Add the video first (videoFileId).');
    }
    return changes;
  });
}

/** POST /v1/sos/:id/message/images: adds one photo (at most 5 in all). */
export async function addImage(userId: string, id: string, fileId: string) {
  await openOwnSos(userId, id);
  await assertOwnFile(userId, fileId, 'sos_image', 'fileId');
  return apply(userId, id, (before) => {
    const list = before.message_image_file_ids ?? [];
    if (list.includes(fileId)) return { message_image_file_ids: list };
    if (list.length >= MAX_SOS_IMAGES) {
      throw AppError.businessRule(
        'SOS_MESSAGE_IMAGE_LIMIT',
        `An SOS message can have at most ${MAX_SOS_IMAGES} photos. Remove one first.`,
      );
    }
    return { message_image_file_ids: [...list, fileId], message_updated_at: new Date() };
  });
}

/** DELETE /v1/sos/:id/message/images/:fileId: removes one photo (the file is dropped). */
export async function removeImage(userId: string, id: string, fileId: string) {
  await openOwnSos(userId, id);
  return apply(userId, id, (before) => {
    const list = before.message_image_file_ids ?? [];
    if (!list.includes(fileId)) throw AppError.notFound('Photo not found in this SOS message.');
    return {
      message_image_file_ids: list.filter((x) => x !== fileId),
      message_updated_at: new Date(),
    };
  });
}

/**
 * GET /v1/sos/:id/message: the requester and accepted responders (also after the end), and alerted
 * advocates who have not answered yet while the SOS is live. Everyone else 404.
 */
export async function getMessage(userId: string, id: string) {
  const { incident, access } = await incidentFor(userId, id, ['requester', 'responder', 'alerted']);
  if (access === 'alerted') {
    const me = await db
      .selectFrom('sos_responders')
      .select('status')
      .where('incident_id', '=', id)
      .where('advocate_id', '=', userId)
      .executeTakeFirst();
    if (me?.status !== 'notified' || !isLive(incident.status)) {
      throw AppError.notFound('SOS not found.');
    }
  }
  return messageView(incident);
}
