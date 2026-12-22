import { assertEntitlement } from '../billing/entitlements.js';
import { sql } from 'kysely';
import { CREDITS } from '../../config/credits.js';
import { OPEN_REQUESTS } from '../../config/open-requests.js';
import { db } from '../../db/kysely.js';
import { hasContactDetails } from '../../lib/contactDetails.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { publish } from '../../realtime/publish.js';
import { notify } from '../notifications/notify.js';
import { findListed } from '../advocates/locations.repo.js';
import { toCards } from '../advocates/nearby.service.js';
import type { Executor } from '../auth/auth.repo.js';
import { announceRefunds, refundTx } from './open-requests.refunds.js';
import * as repo from './open-requests.repo.js';
import type {
  CloseRequestBody,
  CreateRequestBody,
  MineQuery,
  MyRequest,
  MyRequestDetail,
  RequestStatus,
  UpdateRequestBody,
} from './open-requests.schemas.js';

/**
 * Open client requests, the client's side (plans/15d-open-requests.md).
 *
 *   open → full (the last accept) | closed (client) | expired (job) | removed (moderator)
 *   full → closed | expired | removed
 *
 * The chats, leads and bookings an accept created go on after the request ends. Never log the text
 * of a request (ids only).
 */
const HOUR = 3600_000;
const DAY = 24 * HOUR;
export const requestNotFound = () => AppError.notFound('Request not found.');
export const requestConflict = (status: string) =>
  AppError.conflict(
    'OPEN_REQUEST_STATE_CONFLICT',
    status === 'expired' ? 'This request has expired.' : 'This request is no longer open.',
    { status },
  );
const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

/** After commit: the client and the advocates who accepted refetch. Ids only. */
export async function requestChanged(id: string, clientId: string, status: RequestStatus) {
  const accepts = await repo.listAccepts(db, id);
  for (const u of [clientId, ...accepts.map((a) => a.advocate_id)]) {
    publish(`user:${u}`, 'open_request:updated', { requestId: id, status });
  }
}

/** Past its time but not yet closed by the job: already expired for everyone. */
export function statusNow(r: { status: string; expires_at: Date | string }): RequestStatus {
  const late = ['open', 'full'].includes(r.status) && new Date(r.expires_at) <= new Date();
  return late ? 'expired' : (r.status as RequestStatus);
}

function toMine(r: Omit<repo.RequestRow, 'location'>): MyRequest {
  return {
    id: r.id,
    matterType: r.matter_type as MyRequest['matterType'],
    description: r.description,
    areaText: r.area_text,
    urgency: r.urgency as MyRequest['urgency'],
    preferredMode: r.preferred_mode as MyRequest['preferredMode'],
    status: statusNow(r),
    acceptCount: r.accept_count,
    maxAccepts: r.max_accepts,
    createdAt: iso(r.created_at)!,
    expiresAt: iso(r.expires_at)!,
    endedAt: iso(r.ended_at),
    closedReason: r.closed_reason as MyRequest['closedReason'],
    chosenAdvocateId: r.chosen_advocate_id,
  };
}

const isTime = (v: string | null) => v !== null && !Number.isNaN(Date.parse(v));

/** GET /v1/open-requests/mine: newest first. */
export async function listMine(me: string, q: MineQuery) {
  const c = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : undefined;
  const active = sql<boolean>`(status in ('open', 'full') and expires_at > now())`;
  const rows = await db
    .selectFrom('open_requests')
    .selectAll()
    .select(sql<string>`created_at::text`.as('created_text'))
    .where('client_id', '=', me)
    .$if(q.status === 'active', (qb) => qb.where(active))
    .$if(q.status === 'ended', (qb) => qb.where(sql<boolean>`not ${active}`))
    .$if(c !== undefined, (qb) =>
      qb.where(sql<boolean>`(created_at, id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: page.map(toMine),
    nextCursor: rows.length > q.limit && last ? encodeCursor([last.created_text, last.id]) : null,
  };
}

/** GET /v1/open-requests/mine/:id: with the advocates who accepted (never who hid or skipped it). */
export async function getMine(me: string, id: string): Promise<MyRequestDetail> {
  const row = await db
    .selectFrom('open_requests')
    .selectAll()
    .where('id', '=', id)
    .where('client_id', '=', me)
    .executeTakeFirst();
  if (!row) throw requestNotFound();
  const advocates: MyRequestDetail['advocates'] = [];
  for (const a of await repo.listAccepts(db, id)) {
    // Same rule as search: verified, active, not blocked either way.
    const listed = await findListed(db, me, a.advocate_id, null);
    if (!listed) continue;
    advocates.push({
      advocate: (await toCards([listed]))[0]!,
      chatThreadId: a.chat_thread_id,
      consultationId: a.consultation_id,
      acceptedAt: iso(a.accepted_at)!,
    });
  }
  return { ...toMine(row), advocates };
}

// ---------------------------------------------------------------------------------------------
// Create, edit, close
// ---------------------------------------------------------------------------------------------

function assertNoContact(b: { description?: string; areaText?: string }): void {
  const field = (['description', 'areaText'] as const).find((k) => hasContactDetails(b[k] ?? ''));
  if (!field) return;
  throw AppError.businessRule(
    'CONTACT_IN_TEXT',
    'Remove phone numbers, emails and links. Advocates contact you in the app.',
    { field },
  );
}

function limitReached(scope: string, limit: number, message: string, retryAt?: Date) {
  return new AppError(429, 'OPEN_REQUEST_LIMIT_REACHED', message, {
    details: { scope, limit, ...(retryAt && { retryAt: retryAt.toISOString() }) },
    ...(retryAt && {
      retryAfterSec: Math.max(1, Math.ceil((retryAt.getTime() - Date.now()) / 1000)),
    }),
  });
}

/** The last removals by a moderator: too many close together → no new requests for a while. */
async function assertNotPaused(trx: Executor, me: string): Promise<void> {
  const { limit, windowDays, blockDays } = OPEN_REQUESTS.removed;
  const rows = await trx
    .selectFrom('open_requests')
    .select('ended_at')
    .where('client_id', '=', me)
    .where('status', '=', 'removed')
    .where('ended_at', 'is not', null)
    .orderBy('ended_at', 'desc')
    .limit(limit)
    .execute();
  if (rows.length < limit) return;
  const newest = new Date(rows[0]!.ended_at!).getTime();
  const oldest = new Date(rows.at(-1)!.ended_at!).getTime();
  const until = newest + blockDays * DAY;
  if (newest - oldest > windowDays * DAY || until <= Date.now()) return;
  throw new AppError(
    403,
    'OPEN_REQUESTS_PAUSED',
    'A moderator removed your last requests. You can post again later.',
    { details: { until: new Date(until).toISOString() } },
  );
}

async function assertRoom(trx: Executor, me: string): Promise<void> {
  const now = Date.now();
  const recent = await trx
    .selectFrom('open_requests')
    .select(['status', 'created_at', 'expires_at'])
    .where('client_id', '=', me)
    .where((eb) => eb.or([eb('status', '=', 'open'), eb('created_at', '>', new Date(now - DAY))]))
    .orderBy('created_at')
    .execute();
  if (recent.filter((r) => statusNow(r) === 'open').length >= OPEN_REQUESTS.maxOpen) {
    throw limitReached(
      'open',
      OPEN_REQUESTS.maxOpen,
      `You can have at most ${OPEN_REQUESTS.maxOpen} open requests. Close one first.`,
    );
  }
  const today = recent.filter((r) => new Date(r.created_at).getTime() > now - DAY);
  if (today.length >= OPEN_REQUESTS.maxPerDay) {
    throw limitReached(
      'day',
      OPEN_REQUESTS.maxPerDay,
      `You can post at most ${OPEN_REQUESTS.maxPerDay} requests a day.`,
      new Date(new Date(today[0]!.created_at).getTime() + DAY),
    );
  }
}

/** POST /v1/open-requests: live at once. */
export async function createRequest(me: string, b: CreateRequestBody): Promise<MyRequestDetail> {
  assertNoContact(b);
  const id = await db.transaction().execute(async (trx) => {
    await repo.lockClient(trx, me);
    await assertNotPaused(trx, me);
    await assertRoom(trx, me);
    await assertEntitlement(trx, me, 'openRequestsPerMonth');
    const row = await trx
      .insertInto('open_requests')
      .values({
        client_id: me,
        matter_type: b.matterType,
        description: b.description,
        area_text: b.areaText,
        location: repo.snappedPoint(b),
        urgency: b.urgency,
        preferred_mode: b.preferredMode,
        cost_credits: CREDITS.costPerAccept,
        max_accepts: OPEN_REQUESTS.maxAccepts,
        expires_at: new Date(Date.now() + OPEN_REQUESTS.expiryHours[b.urgency] * HOUR),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  return getMine(me, id);
}

/** Locked and mine, else 404; past its time or ended → 409. */
async function lockMine(trx: Executor, me: string, id: string) {
  const row = await repo.lockRequest(trx, id);
  if (!row || row.client_id !== me) throw requestNotFound();
  const status = statusNow(row);
  if (status !== 'open' && status !== 'full') throw requestConflict(status);
  return row;
}

/** PATCH /v1/open-requests/:id: until the first accept (advocates paid for what they read). */
export async function updateRequest(me: string, id: string, b: UpdateRequestBody) {
  assertNoContact(b);
  await db.transaction().execute(async (trx) => {
    const row = await lockMine(trx, me, id);
    if (row.accept_count > 0) {
      throw AppError.conflict(
        'OPEN_REQUEST_LOCKED',
        'An advocate already accepted this request, so it can’t be changed.',
      );
    }
    await trx
      .updateTable('open_requests')
      .set({
        ...(b.matterType !== undefined && { matter_type: b.matterType }),
        ...(b.description !== undefined && { description: b.description }),
        ...(b.areaText !== undefined && { area_text: b.areaText }),
        ...(b.preferredMode !== undefined && { preferred_mode: b.preferredMode }),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
  });
  return getMine(me, id);
}

/** POST /v1/open-requests/:id/close */
export async function closeRequest(me: string, id: string, b: CloseRequestBody) {
  const refunded = await db.transaction().execute(async (trx) => {
    const row = await lockMine(trx, me, id);
    if (b.advocateId && (await repo.myState(trx, id, b.advocateId)) !== 'accepted') {
      throw AppError.businessRule(
        'ADVOCATE_NOT_IN_REQUEST',
        'Pick an advocate who accepted this request.',
      );
    }
    await trx
      .updateTable('open_requests')
      .set({
        status: 'closed',
        closed_reason: b.reason,
        chosen_advocate_id: b.advocateId ?? null,
        ended_at: new Date(),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    // Advocates the client never wrote to get their credits back.
    return refundTx(trx, row, 'closed');
  });
  await announceRefunds(id, refunded);
  await requestChanged(id, me, 'closed');
  return getMine(me, id);
}

// ---------------------------------------------------------------------------------------------
// Expiry (job `open_requests`, every 5 minutes)
// ---------------------------------------------------------------------------------------------

export async function expireRequests(): Promise<{ expired: number }> {
  const rows = await db
    .updateTable('open_requests')
    .set({ status: 'expired', ended_at: sql<Date>`expires_at`, updated_at: new Date() })
    .where('status', 'in', ['open', 'full'])
    .where('expires_at', '<=', sql<Date>`now()`)
    .returning(['id', 'client_id'])
    .execute();
  for (const r of rows) {
    await requestChanged(r.id, r.client_id, 'expired');
    await notify('open_request.expired', {
      recipients: [r.client_id],
      data: { requestId: r.id },
      dedupeKey: `open_request.expired:${r.id}`,
    });
  }
  return { expired: rows.length };
}
