import { assertEntitlement } from '../billing/entitlements.js';
import { NEARBY } from '../../config/nearby.js';
import { CONSULTATION_CLIENT_REMINDERS } from '../../config/reminders.js';
import { RETENTION } from '../../config/retention.js';
import { db } from '../../db/kysely.js';
import { isBlockedEitherWay } from '../../lib/blocks.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { addCalendarDays, istDateOf, istDateTimeToUtc } from '../../lib/istDate.js';
import { logger } from '../../lib/logger.js';
import { publish } from '../../realtime/publish.js';
import { findListed } from '../advocates/locations.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import { openConsultationThread, systemMessage } from '../chat/chat.threads.js';
import { avatarUrlFor } from '../files/files.service.js';
import {
  insertClientAppLead,
  syncConsultationLead,
  type ConsultationLeadOutcome,
} from '../leads/leads.service.js';
import { notify } from '../notifications/notify.js';
import { cancelReminders, setReminders } from '../reminders/reminders.service.js';
import type { NotificationEvent } from '../notifications/notify.catalog.js';
import { changed, clearReschedule } from './consultations.lead.js';
import * as repo from './consultations.repo.js';
import {
  ENDED_STATUSES,
  OPEN_STATUSES,
  type AcceptBody,
  type CancelBody,
  type RescheduleBody,
  type Consultation,
  type ConsultationStatus,
  type CreateConsultationBody,
  type DeclineBody,
  type ListConsultationsQuery,
  type ProposeBody,
  type WithdrawBody,
} from './consultations.schemas.js';

/**
 * Consultation requests, Module 15a (spec-v2 §2 / §5, plans/15-consultations.md, decided 17 Dec).
 *
 *   pending  → accepted | proposed | declined   (owning advocate, before expiresAt)
 *   proposed → proposed                         (advocate proposes again)
 *   proposed → accepted                         (client confirms, before expiresAt)
 *   pending | proposed → withdrawn              (client)
 *   pending | proposed → expired                (job consultations.expire)
 * Anything else → 409 CONSULTATION_STATE_CONFLICT { status, allowed }.
 *
 * Each request has a client_app lead (created in the same transaction); every change syncs the
 * lead one way (consultation → lead). Not visible (not yours, blocked either way) → 404.
 * Never log a request's description (ids only).
 */
export const CONSULTATION_LIMITS = {
  /** Open (pending + proposed) requests per client. */
  maxOpen: 5,
  /** New requests per client in any 24 hours. */
  maxPerDay: 10,
  /** Days after a decline before the same client can ask the same advocate again. */
  cooldownDays: 7,
  /** Hours an open request waits for a reply. */
  expiryHours: 72,
} as const;

const HOUR = 3600_000;
const DAY = 24 * HOUR;

type Role = 'client' | 'advocate';
export interface Actor {
  userId: string;
  role: Role;
}
type Action =
  | 'accept'
  | 'propose'
  | 'decline'
  | 'confirm'
  | 'withdraw'
  | 'reschedule'
  | 'reschedule_confirm'
  | 'reschedule_reject'
  | 'cancel'
  | 'complete'
  | 'no_show';

const BOTH: readonly Role[] = ['client', 'advocate'];
/** Which action is allowed from which status (and by whom). Time rules are checked per action. */
const ALLOWED: Record<Action, { roles: readonly Role[]; from: readonly ConsultationStatus[] }> = {
  accept: { roles: ['advocate'], from: ['pending'] },
  propose: { roles: ['advocate'], from: ['pending', 'proposed'] },
  decline: { roles: ['advocate'], from: ['pending'] },
  confirm: { roles: ['client'], from: ['proposed'] },
  withdraw: { roles: ['client'], from: ['pending', 'proposed'] },
  // 15b: a booked (accepted) consultation.
  reschedule: { roles: BOTH, from: ['accepted'] },
  reschedule_confirm: { roles: BOTH, from: ['accepted'] },
  reschedule_reject: { roles: BOTH, from: ['accepted'] },
  cancel: { roles: BOTH, from: ['accepted'] },
  complete: { roles: ['advocate'], from: ['accepted'] },
  no_show: { roles: ['advocate'], from: ['accepted'] },
};

/** Actions this side may take from a status (for 409 details and the app's buttons). */
export function allowedActions(status: ConsultationStatus, role: Role): Action[] {
  return (Object.keys(ALLOWED) as Action[]).filter(
    (a) => ALLOWED[a].roles.includes(role) && ALLOWED[a].from.includes(status),
  );
}

const notFound = () => AppError.notFound('Consultation not found.');

function stateConflict(status: ConsultationStatus, role: Role): AppError {
  return AppError.conflict(
    'CONSULTATION_STATE_CONFLICT',
    status === 'expired'
      ? 'This request has expired.'
      : `This request is ${status.replace('_', ' ')}; that can't be done now.`,
    { status, allowed: allowedActions(status, role) },
  );
}

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

async function toConsultation(row: repo.ConsultationRow, role: Role): Promise<Consultation> {
  const status = row.status as ConsultationStatus;
  const open = (OPEN_STATUSES as readonly string[]).includes(status);
  return {
    id: row.id,
    status,
    matterType: row.matter_type as Consultation['matterType'],
    description: row.description,
    preferredMode: row.preferred_mode as Consultation['preferredMode'],
    preferredAt: iso(row.preferred_at),
    startsAt: iso(row.starts_at),
    durationMin: row.duration_min,
    mode: row.booked_mode as Consultation['mode'],
    place: row.place,
    expiresAt: open ? iso(row.expires_at) : null,
    client: {
      id: row.client_id,
      name: row.client_name ?? 'Advo360 user',
      photoUrl: await avatarUrlFor(row.client_avatar_file_id),
    },
    advocate: {
      id: row.advocate_id,
      name: row.advocate_full_name ?? row.advocate_roll_name ?? 'Advocate',
      photoUrl: await avatarUrlFor(row.advocate_avatar_file_id),
      area: row.chamber_area ?? row.chamber_city ?? null,
    },
    distanceKm: row.distance_km === null ? null : Number(row.distance_km),
    chatThreadId: row.chat_thread_id,
    leadId: role === 'advocate' ? (row.lead_id ?? null) : null,
    declineReason: row.decline_reason,
    endReason: row.end_reason,
    endedBy: row.ended_by as Consultation['endedBy'],
    videoAvailable: false,
    createdAt: iso(row.created_at)!,
    respondedAt: iso(row.responded_at),
    endedAt: iso(row.ended_at),
    reschedule:
      status === 'accepted' && row.reschedule_starts_at && row.reschedule_by
        ? {
            startsAt: iso(row.reschedule_starts_at)!,
            durationMin: row.reschedule_duration_min!,
            mode: row.reschedule_mode as NonNullable<Consultation['mode']>,
            place: row.reschedule_place,
            proposedBy: row.reschedule_by as Role,
            proposedAt: iso(row.reschedule_at)!,
          }
        : null,
  };
}

/** One request for one side; blocked either way → 404. */
async function loadView(executor: Executor, id: string, actor: Actor) {
  const row = await repo.findView(executor, id, actor);
  if (!row) throw notFound();
  if (await isBlockedEitherWay(executor, row.client_id, row.advocate_id)) throw notFound();
  return row;
}

export async function getConsultation(actor: Actor, id: string): Promise<Consultation> {
  await expireIfDue(id);
  return toConsultation(await loadView(db, id, actor), actor.role);
}

const STATUS_FILTER: Record<
  ListConsultationsQuery['status'],
  readonly ConsultationStatus[] | null
> = {
  open: OPEN_STATUSES,
  pending: ['pending'],
  proposed: ['proposed'],
  accepted: ['accepted'],
  ended: ENDED_STATUSES,
  all: null,
};

const isIsoTime = (v: unknown) => typeof v === 'string' && !Number.isNaN(Date.parse(v));

/** GET /v1/consultations: the client's own requests, or the advocate's incoming ones. Newest first. */
export async function listConsultations(actor: Actor, q: ListConsultationsQuery) {
  let after: { createdAt: string; id: string } | undefined;
  if (q.cursor) {
    const [createdAt, id] = decodeCursor(q.cursor, [isIsoTime, isUuidValue]) as [string, string];
    after = { createdAt, id };
  }
  const rows = await repo.listViews(db, {
    ...actor,
    statuses: STATUS_FILTER[q.status],
    after,
    limit: q.limit,
  });
  const more = rows.length > q.limit;
  const page = rows.slice(0, q.limit);
  // Blocked either way: hidden (the other side never learns about the block).
  const visible: repo.ConsultationRow[] = [];
  for (const r of page) {
    if (!(await isBlockedEitherWay(db, r.client_id, r.advocate_id))) visible.push(r);
  }
  const last = page[page.length - 1];
  return {
    items: await Promise.all(visible.map((r) => toConsultation(r, actor.role))),
    nextCursor:
      more && last ? encodeCursor([new Date(last.created_at).toISOString(), last.id]) : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------------------------

function limitError(code: string, message: string, retryAt: Date, details: object) {
  const retryAfterSec = Math.max(1, Math.ceil((retryAt.getTime() - Date.now()) / 1000));
  return new AppError(429, code, message, {
    details: { ...details, retryAt: retryAt.toISOString() },
    retryAfterSec,
  });
}

/** POST /v1/consultations (client). */
export async function createConsultation(
  clientId: string,
  body: CreateConsultationBody,
): Promise<Consultation> {
  const from =
    body.lat !== undefined && body.lng !== undefined ? { lat: body.lat, lng: body.lng } : null;
  const { id, leadId } = await db.transaction().execute(async (trx) => {
    // Only an advocate Nearby / search would show (verified, active, not blocked, not yourself).
    const listed = await findListed(trx, clientId, body.advocateId, from);
    if (!listed) throw AppError.notFound('Advocate not found.');

    await repo.lockClient(trx, clientId);
    const open = await repo.findOpenPair(trx, clientId, body.advocateId);
    if (open) {
      throw AppError.conflict(
        'CONSULTATION_ALREADY_OPEN',
        'You already have an open request with this advocate.',
        { consultation: { id: open.id, status: open.status } },
      );
    }
    const now = Date.now();
    const declined = await repo.findDeclineSince(
      trx,
      clientId,
      body.advocateId,
      new Date(now - CONSULTATION_LIMITS.cooldownDays * DAY),
    );
    if (declined?.responded_at) {
      throw limitError(
        'CONSULTATION_COOLDOWN',
        'This advocate declined your last request. You can ask them again after 7 days.',
        new Date(
          new Date(declined.responded_at).getTime() + CONSULTATION_LIMITS.cooldownDays * DAY,
        ),
        { days: CONSULTATION_LIMITS.cooldownDays },
      );
    }
    if ((await repo.countOpen(trx, clientId)) >= CONSULTATION_LIMITS.maxOpen) {
      throw new AppError(
        429,
        'CONSULTATION_LIMIT_REACHED',
        `You can have at most ${CONSULTATION_LIMITS.maxOpen} open requests. Withdraw one or wait for a reply.`,
        { details: { scope: 'open', limit: CONSULTATION_LIMITS.maxOpen } },
      );
    }
    const recent = await repo.createdSince(trx, clientId, new Date(now - DAY));
    if (recent.length >= CONSULTATION_LIMITS.maxPerDay) {
      throw limitError(
        'CONSULTATION_LIMIT_REACHED',
        `You can send at most ${CONSULTATION_LIMITS.maxPerDay} requests a day. Please try again later.`,
        new Date(new Date(recent[0]!.created_at).getTime() + DAY),
        { scope: 'day', limit: CONSULTATION_LIMITS.maxPerDay },
      );
    }

    await assertEntitlement(trx, clientId, 'consultationRequestsPerMonth');

    const client = await trx
      .selectFrom('users')
      .select(['full_name'])
      .where('id', '=', clientId)
      .executeTakeFirstOrThrow();
    const newId = await repo.insertRequest(trx, {
      client_id: clientId,
      advocate_id: body.advocateId,
      matter_type: body.matterType,
      description: body.description,
      preferred_mode: body.preferredMode,
      preferred_at: body.preferredAt ?? null,
      distance_km: listed.bucket === null ? null : listed.bucket * NEARBY.roundStepKm,
      expires_at: new Date(now + CONSULTATION_LIMITS.expiryHours * HOUR),
    });
    // The advocate's lead, in the same transaction (no phone, no email: decided 17 Dec).
    const newLeadId = await insertClientAppLead(trx, {
      advocateId: body.advocateId,
      clientId,
      clientName: client.full_name ?? '',
      matterType: body.matterType,
      enquiry: body.description,
      consultationId: newId,
    });
    return { id: newId, leadId: newLeadId };
  });

  // After commit. Only consultation.new (no lead.new for client_app leads: decided 17 Dec).
  await notify('consultation.new', {
    recipients: [body.advocateId],
    data: { consultationId: id, leadId },
    dedupeKey: `consultation.new:${id}`,
  });
  changed(id, clientId, body.advocateId, 'pending');
  return toConsultation(await loadView(db, id, { userId: clientId, role: 'client' }), 'client');
}

// ---------------------------------------------------------------------------------------------
// State changes
// ---------------------------------------------------------------------------------------------

interface Change {
  row: repo.RequestRow;
  status: ConsultationStatus;
  leadId: string | null;
  push?: { event: NotificationEvent; to: string; withLead?: boolean; key: string };
  /** The chat that got a new system line (Module 16). */
  chatThreadId?: string | null;
}

/**
 * Locks the request, checks it is this side's and visible, checks the action is allowed from its
 * status, then runs `apply` (which updates it and syncs the lead). Pushes after commit.
 */
async function transition(
  actor: Actor,
  id: string,
  action: Action,
  apply: (trx: Executor, row: repo.RequestRow) => Promise<Omit<Change, 'row'> | 'unchanged'>,
): Promise<Consultation> {
  await expireIfDue(id);
  const result = await db.transaction().execute(async (trx) => {
    const row = await repo.lockRequest(trx, id);
    const mine =
      row && (actor.role === 'client' ? row.client_id : row.advocate_id) === actor.userId;
    if (!row || !mine) throw notFound();
    if (await isBlockedEitherWay(trx, row.client_id, row.advocate_id)) throw notFound();
    const status = row.status as ConsultationStatus;
    // Confirming an already accepted request again: nothing to do (a retry after a lost reply).
    if (action === 'confirm' && status === 'accepted') return 'unchanged' as const;
    if (!ALLOWED[action].from.includes(status)) throw stateConflict(status, actor.role);
    const change = await apply(trx, row);
    return change === 'unchanged' ? change : { ...change, row };
  });
  if (result !== 'unchanged') {
    const { row, status, leadId, push, chatThreadId } = result;
    if (push) {
      await notify(push.event, {
        recipients: [push.to],
        data: { consultationId: row.id, ...(push.withLead && { leadId }) },
        dedupeKey: push.key,
      });
    }
    changed(row.id, row.client_id, row.advocate_id, status);
    if (chatThreadId) {
      for (const u of [row.client_id, row.advocate_id]) {
        publish(`user:${u}`, 'chat:thread', { threadId: chatThreadId });
      }
    }
  }
  return getConsultation(actor, id);
}

/** Accepting (or confirming) opens the pair's chat, or reuses it (plans/16-chat.md). */
const openChat = (trx: Executor, row: repo.RequestRow) =>
  openConsultationThread(trx, {
    consultationId: row.id,
    clientId: row.client_id,
    advocateId: row.advocate_id,
  });

/** A line in the pair's chat; nothing when the request never opened one. */
async function chatLine(trx: Executor, row: repo.RequestRow, text: string) {
  if (row.chat_thread_id) await systemMessage(trx, row.chat_thread_id, text);
  return row.chat_thread_id;
}

const booked = (row: repo.RequestRow): ConsultationLeadOutcome => ({
  kind: 'booked',
  startsAt: new Date(row.starts_at!),
  durationMin: row.duration_min!,
  mode: row.booked_mode!,
  place: row.place,
});

/** POST /:id/accept (advocate): with a time = booked; with none = talk first (lead contacted). */
export async function accept(actor: Actor, id: string, body: AcceptBody) {
  return transition(actor, id, 'accept', async (trx, row) => {
    const withTime = body.startsAt !== undefined;
    const slot = withTime
      ? {
          starts_at: body.startsAt!,
          duration_min: body.durationMin!,
          booked_mode: body.mode!,
          place: body.place ?? null,
        }
      : { starts_at: null, duration_min: null, booked_mode: null, place: null };
    await repo.updateRequest(trx, row.id, {
      status: 'accepted',
      ...slot,
      expires_at: null,
      responded_at: new Date(),
    });
    const leadId = await syncConsultationLead(
      trx,
      row.id,
      withTime ? booked({ ...row, ...slot }) : { kind: 'accepted' },
      actor.userId,
    );
    await syncClientReminders(trx, row.id);
    return {
      status: 'accepted',
      leadId,
      chatThreadId: await openChat(trx, row),
      push: {
        event: 'consultation.accepted',
        to: row.client_id,
        key: `consultation.accepted:${row.id}`,
      },
    };
  });
}

/** POST /:id/propose (advocate): one time for the client to confirm; again = a new time. */
export async function propose(actor: Actor, id: string, body: ProposeBody) {
  return transition(actor, id, 'propose', async (trx, row) => {
    const now = Date.now();
    const expires = Math.min(now + CONSULTATION_LIMITS.expiryHours * HOUR, body.startsAt.getTime());
    await repo.updateRequest(trx, row.id, {
      status: 'proposed',
      starts_at: body.startsAt,
      duration_min: body.durationMin,
      booked_mode: body.mode,
      place: body.place ?? null,
      expires_at: new Date(expires),
      responded_at: new Date(now),
    });
    // A proposal is a reply: the lead counts as contacted.
    const leadId = await syncConsultationLead(trx, row.id, { kind: 'accepted' }, actor.userId);
    return {
      status: 'proposed',
      leadId,
      push: {
        event: 'consultation.proposed',
        to: row.client_id,
        key: `consultation.proposed:${row.id}:${Date.now()}`,
      },
    };
  });
}

/** POST /:id/decline (advocate): the lead is closed (not a fit). */
export async function decline(actor: Actor, id: string, body: DeclineBody) {
  return transition(actor, id, 'decline', async (trx, row) => {
    const now = new Date();
    await repo.updateRequest(trx, row.id, {
      status: 'declined',
      decline_reason: body.reason ?? null,
      responded_at: now,
      expires_at: null,
      ended_at: now,
      ended_by: 'advocate',
    });
    const leadId = await syncConsultationLead(
      trx,
      row.id,
      {
        kind: 'closed',
        reason: 'not_a_fit',
        by: 'consultation_declined',
        text: 'Request declined',
      },
      actor.userId,
    );
    return {
      status: 'declined',
      leadId,
      push: {
        event: 'consultation.declined',
        to: row.client_id,
        key: `consultation.declined:${row.id}`,
      },
    };
  });
}

/** POST /:id/confirm (client): accepts the proposed time; the lead is booked. */
export async function confirm(actor: Actor, id: string) {
  return transition(actor, id, 'confirm', async (trx, row) => {
    if (row.starts_at && new Date(row.starts_at).getTime() <= Date.now()) {
      throw stateConflict('expired', actor.role);
    }
    await repo.updateRequest(trx, row.id, { status: 'accepted', expires_at: null });
    const leadId = await syncConsultationLead(trx, row.id, booked(row), actor.userId);
    await syncClientReminders(trx, row.id);
    return {
      status: 'accepted',
      leadId,
      chatThreadId: await openChat(trx, row),
      push: {
        event: 'consultation.confirmed',
        to: row.advocate_id,
        withLead: true,
        key: `consultation.confirmed:${row.id}`,
      },
    };
  });
}

/** POST /:id/withdraw (client): the lead is closed (lost). No push (realtime only). */
export async function withdraw(actor: Actor, id: string, body: WithdrawBody) {
  return transition(actor, id, 'withdraw', async (trx, row) => {
    await repo.updateRequest(trx, row.id, {
      status: 'withdrawn',
      expires_at: null,
      ended_at: new Date(),
      ended_by: 'client',
      end_reason: body.reason ?? null,
    });
    const leadId = await syncConsultationLead(
      trx,
      row.id,
      { kind: 'closed', reason: 'lost', by: 'consultation_withdrawn', text: 'Client withdrew' },
      actor.userId,
    );
    return { status: 'withdrawn', leadId };
  });
}

// ---------------------------------------------------------------------------------------------
// Expiry (job consultations.expire, every 5 min; also checked before any read / change)
// ---------------------------------------------------------------------------------------------

/** Expires one request if it is open and past expiresAt. true = it expired now. */
async function expireOne(id: string): Promise<boolean> {
  const row = await db.transaction().execute(async (trx) => {
    const r = await repo.lockRequest(trx, id);
    if (!r || !(OPEN_STATUSES as readonly string[]).includes(r.status)) return null;
    if (!r.expires_at || new Date(r.expires_at).getTime() > Date.now()) return null;
    await repo.updateRequest(trx, id, {
      status: 'expired',
      expires_at: null,
      ended_at: new Date(),
      ended_by: 'system',
    });
    await syncConsultationLead(
      trx,
      id,
      { kind: 'closed', reason: 'lost', by: 'consultation_expired', text: 'Request expired' },
      null,
    );
    return r;
  });
  if (!row) return false;
  await notify('consultation.expired', {
    recipients: [row.client_id],
    data: { consultationId: id },
    dedupeKey: `consultation.expired:${id}`,
  });
  changed(id, row.client_id, row.advocate_id, 'expired');
  return true;
}

async function expireIfDue(id: string): Promise<void> {
  const [due] = await repo.findDueIds(db, 1, id);
  if (due) await expireOne(due);
}

/** One expiry run: open requests past expiresAt → expired, lead closed (lost), client told. */
export async function runConsultationExpiry(batch = 200): Promise<{ expired: number }> {
  let expired = 0;
  for (const id of await repo.findDueIds(db, batch)) {
    try {
      if (await expireOne(id)) expired++;
    } catch (err) {
      logger.error({ err, consultationId: id }, 'consultation expiry failed');
    }
  }
  return { expired };
}

/** purge.consultations: ended requests 24 months after they ended (PURGE_MODE=report first). */
export async function countConsultationsToPurge(): Promise<number> {
  return repo.countEndedToPurge(db, RETENTION.endedConsultationsMonths);
}
export async function purgeEndedConsultations(): Promise<number> {
  return repo.purgeEnded(db, RETENTION.endedConsultationsMonths);
}

// ---------------------------------------------------------------------------------------------
// 15b: booked consultations (reschedule, cancel, complete, no-show) + the client's reminders
// ---------------------------------------------------------------------------------------------

/**
 * The client's reminders for a booked consultation: 19:00 IST the evening before + 1 h before
 * (only when the start is at least 65 min away: its text says "in 1 hour"). Times already past are
 * skipped. Anything else (no time, not accepted) → none.
 */
export function clientReminderTimes(startsAt: Date, now = new Date()) {
  const r = CONSULTATION_CLIENT_REMINDERS;
  const out: { fireAt: Date; slot: 'evening_before' | 'hour_before' }[] = [];
  const evening = istDateTimeToUtc(addCalendarDays(istDateOf(startsAt), -1), r.eveningBeforeIst);
  if (evening.getTime() > now.getTime()) out.push({ fireAt: evening, slot: 'evening_before' });
  if (startsAt.getTime() - now.getTime() >= r.hourBeforeMinLeadMin * 60_000) {
    out.push({
      fireAt: new Date(startsAt.getTime() - r.hourBeforeMin * 60_000),
      slot: 'hour_before',
    });
  }
  return out;
}

async function syncClientReminders(trx: Executor, id: string): Promise<void> {
  const row = await trx
    .selectFrom('consultation_requests')
    .select(['id', 'status', 'starts_at', 'client_id'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  if (row.status !== 'accepted' || !row.starts_at) {
    await cancelReminders(trx, 'consultation', id);
    return;
  }
  await setReminders(trx, {
    userId: row.client_id,
    sourceType: 'consultation',
    sourceId: id,
    type: 'consultation.reminder',
    reminders: clientReminderTimes(new Date(row.starts_at)).map((t) => ({
      fireAt: t.fireAt,
      data: { consultationId: id, slot: t.slot },
    })),
  });
}

function rule(code: string, message: string, status: ConsultationStatus, role: Role): AppError {
  return AppError.conflict(code, message, { status, allowed: allowedActions(status, role) });
}

const started = (row: repo.RequestRow) =>
  row.starts_at !== null && new Date(row.starts_at).getTime() <= Date.now();
const other = (row: repo.RequestRow, actor: Actor) =>
  actor.role === 'client' ? row.advocate_id : row.client_id;

/**
 * POST /:id/reschedule (client or advocate): proposes a new time for an accepted consultation.
 * The booked time stays until the other side confirms. One open proposal at a time.
 */
export async function reschedule(actor: Actor, id: string, body: RescheduleBody) {
  return transition(actor, id, 'reschedule', async (_trx, row) => {
    if (started(row)) {
      throw rule(
        'CONSULTATION_STARTED',
        'This consultation has already started.',
        'accepted',
        actor.role,
      );
    }
    if (row.reschedule_starts_at) {
      throw rule(
        'CONSULTATION_RESCHEDULE_PENDING',
        'A new time is already waiting for a reply.',
        'accepted',
        actor.role,
      );
    }
    await repo.updateRequest(_trx, row.id, {
      reschedule_starts_at: body.startsAt,
      reschedule_duration_min: body.durationMin ?? row.duration_min ?? 30,
      reschedule_mode: body.mode ?? (row.booked_mode as RescheduleBody['mode']) ?? 'call',
      reschedule_place: body.place !== undefined ? body.place : row.place,
      reschedule_by: actor.role,
      reschedule_at: new Date(),
    });
    return {
      status: 'accepted',
      leadId: null,
      push: {
        event: 'consultation.reschedule_proposed',
        to: other(row, actor),
        key: `consultation.reschedule_proposed:${row.id}:${Date.now()}`,
      },
    };
  });
}

function needProposal(row: repo.RequestRow, actor: Actor) {
  if (!row.reschedule_starts_at || !row.reschedule_by) {
    throw rule(
      'CONSULTATION_NO_RESCHEDULE',
      'There is no new time to answer.',
      'accepted',
      actor.role,
    );
  }
  if (row.reschedule_by === actor.role) {
    throw rule(
      'CONSULTATION_RESCHEDULE_OWN',
      'The other side answers your proposed time.',
      'accepted',
      actor.role,
    );
  }
}

/** POST /:id/reschedule/confirm (the other side): the new time is booked; diary + reminders move. */
export async function confirmReschedule(actor: Actor, id: string) {
  return transition(actor, id, 'reschedule_confirm', async (trx, row) => {
    needProposal(row, actor);
    if (new Date(row.reschedule_starts_at!).getTime() <= Date.now()) {
      throw rule(
        'CONSULTATION_RESCHEDULE_PAST',
        'The proposed time has passed.',
        'accepted',
        actor.role,
      );
    }
    const slot = {
      starts_at: new Date(row.reschedule_starts_at!),
      duration_min: row.reschedule_duration_min!,
      booked_mode: row.reschedule_mode!,
      place: row.reschedule_place,
    };
    await repo.updateRequest(trx, row.id, { ...slot, ...clearReschedule });
    const leadId = await syncConsultationLead(
      trx,
      row.id,
      booked({ ...row, ...slot }),
      actor.userId,
    );
    await syncClientReminders(trx, row.id);
    return {
      status: 'accepted',
      leadId,
      chatThreadId: await chatLine(trx, row, 'Consultation time changed'),
      push: {
        event: 'consultation.rescheduled',
        to: other(row, actor),
        key: `consultation.rescheduled:${row.id}:${Date.now()}`,
      },
    };
  });
}

/** POST /:id/reschedule/reject (the other side): the booked time stays. */
export async function rejectReschedule(actor: Actor, id: string) {
  return transition(actor, id, 'reschedule_reject', async (trx, row) => {
    needProposal(row, actor);
    await repo.updateRequest(trx, row.id, clearReschedule);
    return {
      status: 'accepted',
      leadId: null,
      push: {
        event: 'consultation.reschedule_rejected',
        to: other(row, actor),
        key: `consultation.reschedule_rejected:${row.id}:${new Date(row.reschedule_at!).getTime()}`,
      },
    };
  });
}

/**
 * POST /:id/cancel (client or advocate): before the start (any time when no time is set). The
 * diary appointment and the client's reminders go; the lead stays open with a timeline line (plan).
 */
export async function cancel(actor: Actor, id: string, body: CancelBody) {
  return transition(actor, id, 'cancel', async (trx, row) => {
    if (started(row)) {
      throw rule(
        'CONSULTATION_STARTED',
        'This consultation has already started; it can no longer be cancelled.',
        'accepted',
        actor.role,
      );
    }
    await repo.updateRequest(trx, row.id, {
      status: 'cancelled',
      ...clearReschedule,
      ended_at: new Date(),
      ended_by: actor.role,
      end_reason: body.reason ?? null,
    });
    const leadId = await syncConsultationLead(
      trx,
      row.id,
      {
        kind: 'cancelled',
        text:
          actor.role === 'client'
            ? 'Consultation cancelled by the client'
            : 'Consultation cancelled',
      },
      actor.userId,
    );
    await syncClientReminders(trx, row.id);
    return {
      status: 'cancelled',
      leadId,
      chatThreadId: await chatLine(trx, row, 'Consultation cancelled'),
      push: {
        event: 'consultation.cancelled',
        to: other(row, actor),
        key: `consultation.cancelled:${row.id}`,
      },
    };
  });
}

/** POST /:id/complete (advocate): after the start (any time when no time is set). Lead unchanged. */
export async function complete(actor: Actor, id: string) {
  return transition(actor, id, 'complete', async (trx, row) => {
    if (row.starts_at !== null && !started(row)) {
      throw rule(
        'CONSULTATION_NOT_STARTED',
        'This consultation has not started yet.',
        'accepted',
        actor.role,
      );
    }
    return end(trx, row, actor, 'completed', 'Consultation completed', 'consultation.completed');
  });
}

/** POST /:id/no-show (advocate): after the start only. Lead unchanged (stays open). */
export async function noShow(actor: Actor, id: string) {
  return transition(actor, id, 'no_show', async (trx, row) => {
    if (!started(row)) {
      throw rule(
        'CONSULTATION_NOT_STARTED',
        'This consultation has not started yet.',
        'accepted',
        actor.role,
      );
    }
    return end(
      trx,
      row,
      actor,
      'no_show',
      'Client did not attend the consultation',
      'consultation.no_show',
    );
  });
}

async function end(
  trx: Executor,
  row: repo.RequestRow,
  actor: Actor,
  status: 'completed' | 'no_show',
  text: string,
  event: NotificationEvent,
) {
  await repo.updateRequest(trx, row.id, {
    status,
    ...clearReschedule,
    ended_at: new Date(),
    ended_by: 'advocate',
  });
  const leadId = await syncConsultationLead(
    trx,
    row.id,
    { kind: 'note', text, by: `consultation_${status}` },
    actor.userId,
  );
  await syncClientReminders(trx, row.id);
  // A no-show gets no line: it would accuse the client in the chat.
  const chatThreadId =
    status === 'completed' ? await chatLine(trx, row, 'Consultation completed') : null;
  return {
    status,
    leadId,
    chatThreadId,
    push: { event, to: row.client_id, key: `${event}:${row.id}` },
  };
}
