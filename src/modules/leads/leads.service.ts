import { DIARY_DEFAULT_OFFSETS } from '../../config/reminders.js';
import { db } from '../../db/kysely.js';
import { isBlockedEitherWay } from '../../lib/blocks.js';
import { encrypt } from '../../lib/crypto.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { containsPattern } from '../../lib/search.js';
import { toTimelineEntry } from '../../lib/timeline.js';
import { publish } from '../../realtime/publish.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import * as casesRepo from '../cases/cases.repo.js';
import type { CreateCaseBody } from '../cases/cases.schemas.js';
import { createCase, notifyCaseShared, type Caller } from '../cases/cases.service.js';
import {
  announceEnded,
  endForLead,
  type EndedRequest,
} from '../consultations/consultations.lead.js';
import { lockRequest, type RequestRow } from '../consultations/consultations.repo.js';
import * as diaryRepo from '../diary/diary.repo.js';
import { notify } from '../notifications/notify.js';
import { cancelReminders } from '../reminders/reminders.service.js';
import { syncEventReminders } from '../reminders/reminders.sync.js';
import {
  advocateLabel,
  allowedFrom,
  canMove,
  isOpen,
  nextStep,
  OPEN_STAGES,
  ROUTE_FOR_STAGE,
  type ClosedReason,
  type LeadStage,
} from './lead-stage.js';
import * as repo from './leads.repo.js';
import {
  CONTACT_KINDS,
  type ActivityBody,
  type ConsultationBody,
  type ConvertBody,
  type CreateLeadBody,
  type Lead,
  type LeadActivity,
  type LeadDetail,
  type LeadSummary,
  type ListLeadsQuery,
  type PatchLeadBody,
  type QuoteBody,
  type ReferBody,
  type ReminderBody,
  type StageBody,
} from './leads.schemas.js';

/**
 * Leads (spec-v2 §5, plans/12-leads.md). Owner only: another advocate's lead, a deleted one or a
 * missing one → 404. Never log a lead's phone, email or enquiry (only ids go into logs, audit meta
 * and notification data).
 */

const ACTIVITIES_SHOWN = 100;

const leadNotFound = () => AppError.notFound('Lead not found.');

function stageInvalid(from: LeadStage, to: LeadStage, message?: string): AppError {
  const route = ROUTE_FOR_STAGE[to];
  return AppError.businessRule(
    'LEAD_STAGE_INVALID',
    message ??
      (from === 'retained'
        ? 'This lead is already a case. Its stage can no longer change.'
        : `A lead can't move from ${from} to ${to}.`),
    { from, to, allowed: allowedFrom(from), ...(route && { route }) },
  );
}

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

export function toLead(row: repo.LeadRow): Lead {
  const followUpAt = row.follow_up_at ? new Date(row.follow_up_at) : null;
  const consultationAt = row.consultation_at ? new Date(row.consultation_at) : null;
  const stage = row.stage as LeadStage;
  const closedReason = row.closed_reason as ClosedReason | null;
  return {
    id: row.id,
    name: row.name,
    phone: row.phone_e164,
    email: row.email,
    matterType: row.matter_type as Lead['matterType'],
    area: row.area,
    source: row.source as Lead['source'],
    sourceDetail: row.source_detail,
    enquiry: row.enquiry,
    openRequestId: row.open_request_id,
    stage,
    nextStep: nextStep({ stage, followUpAt, consultationAt, closedReason }),
    feeQuotedPaise: row.fee_quoted_paise === null ? null : Number(row.fee_quoted_paise),
    consultationAt: iso(consultationAt),
    consultationMode: row.consultation_mode as Lead['consultationMode'],
    followUpAt: iso(followUpAt),
    caseId: row.case_id,
    closedReason,
    receivedAt: iso(row.received_at)!,
    updatedAt: iso(row.updated_at)!,
    deletedAt: iso(row.deleted_at),
  };
}

async function ownLead(
  executor: Executor,
  advocateId: string,
  id: string,
  options: { forUpdate?: boolean } = {},
) {
  const row = await repo.findOwnLead(executor, advocateId, id, options);
  if (!row) throw leadNotFound();
  return row;
}

/**
 * Locks the lead and, first, its consultation request (if any): the same order as the consultation
 * routes, so the two can't deadlock.
 */
async function lockLeadAndRequest(trx: Executor, advocateId: string, id: string) {
  const { consultation_request_id: requestId } = await ownLead(trx, advocateId, id);
  const request = requestId ? await lockRequest(trx, requestId) : undefined;
  return { row: await ownLead(trx, advocateId, id, { forUpdate: true }), request };
}

/**
 * Closing or deleting a lead ends the client's live request too; a booked one is taken out of the
 * diary exactly like a normal cancel. Returns the lead as it is now + what to announce on commit.
 */
async function endLiveRequest(
  trx: Executor,
  advocateId: string,
  row: repo.LeadRow,
  request: RequestRow | undefined,
): Promise<{ row: repo.LeadRow; ended: EndedRequest | null }> {
  const ended = await endForLead(trx, request);
  if (ended?.status !== 'cancelled') return { row, ended };
  await syncConsultationLead(
    trx,
    ended.id,
    { kind: 'cancelled', text: 'Consultation cancelled' },
    advocateId,
  );
  return { row: await ownLead(trx, advocateId, row.id, { forUpdate: true }), ended };
}

/** 409 while the client's request is live (booking the time, or referring the lead). */
async function assertNoLiveConsultation(
  trx: Executor,
  row: repo.LeadRow,
  message: string,
  route?: string,
) {
  const live = await repo.findLiveConsultation(trx, row.consultation_request_id);
  if (!live) return;
  throw AppError.conflict('LEAD_HAS_CONSULTATION', message, {
    consultationId: live.id,
    status: live.status,
    ...(route && { route }),
  });
}

async function loadLead(advocateId: string, id: string): Promise<Lead> {
  return toLead(await ownLead(db, advocateId, id));
}

/** Moves the stage (and stamps stage_changed_at) when it changes. */
const stageSet = (row: repo.LeadRow, to: LeadStage): repo.LeadUpdate =>
  row.stage === to ? {} : { stage: to, stage_changed_at: new Date() };

/** Removes a diary event the lead owns, with its reminders. */
async function dropEvent(trx: Executor, eventId: string | null) {
  if (!eventId) return;
  await cancelReminders(trx, 'diary_event', eventId);
  await diaryRepo.deleteEvent(trx, eventId);
}

/**
 * Removes the follow-up event and, when it is still ahead, the consultation appointment (used when
 * a lead is closed, referred or deleted).
 */
async function dropOpenEvents(trx: Executor, row: repo.LeadRow, keepConsultation = false) {
  await dropEvent(trx, row.follow_up_event_id);
  const future = row.consultation_at && new Date(row.consultation_at).getTime() > Date.now();
  if (!keepConsultation && future) await dropEvent(trx, row.diary_event_id);
  return {
    follow_up_event_id: null,
    follow_up_at: null,
    ...(!keepConsultation && future && { diary_event_id: null }),
  } satisfies repo.LeadUpdate;
}

// --- Reads --------------------------------------------------------------------------------------

/** GET /v1/leads. */
export async function listLeads(advocateId: string, query: ListLeadsQuery) {
  let after: repo.LeadListFilters['after'];
  if (query.cursor) {
    const [at, id] = decodeCursor(query.cursor, [
      (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v)),
      isUuidValue,
    ]);
    after = { at: at!, id: id! };
  }
  const deleted = query.deleted === true;
  // Live list defaults to open leads; "Recently deleted" to every stage.
  const stage = query.stage ?? (deleted ? 'all' : 'open');
  const digits = query.q?.replace(/\D/g, '') ?? '';
  const rows = await repo.listLeads(db, {
    advocateId,
    deleted,
    stages: stage === 'all' ? null : stage === 'open' ? OPEN_STAGES : [stage],
    pattern: query.q ? containsPattern(query.q) : undefined,
    phonePattern: digits.length >= 4 ? containsPattern(digits) : undefined,
    source: query.source,
    origin: query.origin,
    matterType: query.matterType,
    after,
    limit: query.limit,
  });
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  return {
    items: page.map(toLead),
    nextCursor:
      rows.length > query.limit && last
        ? encodeCursor([
            new Date((deleted ? last.deleted_at : last.received_at)!).toISOString(),
            last.id,
          ])
        : null,
  };
}

/** GET /v1/leads/summary. */
export async function getSummary(advocateId: string): Promise<LeadSummary> {
  const rows = await repo.summary(db, advocateId);
  const byStage: LeadSummary['byStage'] = {
    new: 0,
    contacted: 0,
    consultation: 0,
    quoted: 0,
    retained: 0,
    closed: 0,
  };
  let feesQuotedPaise = 0;
  for (const r of rows) {
    byStage[r.stage as LeadStage] = Number(r.n);
    if (r.stage === 'quoted') feesQuotedPaise = Number(r.fees);
  }
  return {
    open: OPEN_STAGES.reduce((sum, s) => sum + byStage[s], 0),
    retained: byStage.retained,
    feesQuotedPaise,
    byStage,
  };
}

/** GET /v1/leads/:id: the lead and its timeline (newest first). */
export async function getLead(advocateId: string, id: string): Promise<LeadDetail> {
  const row = await ownLead(db, advocateId, id);
  const activities = await repo.listActivities(db, id, ACTIVITIES_SHOWN);
  return {
    ...toLead(row),
    activities: activities.map((a) => toTimelineEntry<LeadActivity['kind']>(a)),
  };
}

// --- Writes -------------------------------------------------------------------------------------

/** POST /v1/leads (manual "Add lead"). */
export async function createLead(advocateId: string, input: CreateLeadBody): Promise<Lead> {
  const id = await db.transaction().execute(async (trx) => {
    const leadId = await repo.insertLead(trx, {
      advocate_id: advocateId,
      name: input.name,
      phone_e164: input.phone ?? null,
      email: input.email ?? null,
      matter_type: input.matterType ?? null,
      area: input.area ?? null,
      source: input.source,
      source_detail: input.sourceDetail ?? null,
      enquiry: input.enquiry ?? null,
    });
    await repo.insertActivity(trx, {
      lead_id: leadId,
      actor_id: advocateId,
      kind: 'created',
      data: { source: input.source },
    });
    return leadId;
  });
  return loadLead(advocateId, id);
}

/** PATCH /v1/leads/:id: contact or enquiry fields (any stage). */
export async function patchLead(advocateId: string, id: string, patch: PatchLeadBody) {
  await db.transaction().execute(async (trx) => {
    await ownLead(trx, advocateId, id, { forUpdate: true });
    await repo.updateLead(trx, id, {
      ...(patch.name !== undefined && { name: patch.name }),
      ...(patch.phone !== undefined && { phone_e164: patch.phone }),
      ...(patch.email !== undefined && { email: patch.email }),
      ...(patch.matterType !== undefined && { matter_type: patch.matterType }),
      ...(patch.area !== undefined && { area: patch.area }),
      ...(patch.sourceDetail !== undefined && { source_detail: patch.sourceDetail }),
      ...(patch.enquiry !== undefined && { enquiry: patch.enquiry }),
    });
  });
  return loadLead(advocateId, id);
}

/**
 * POST /v1/leads/:id/stage: Mark contacted, Close (Not a fit / lost / ...), Reopen. Closing also
 * ends the client's live consultation request (the client is told, never the close reason).
 */
export async function setStage(advocateId: string, id: string, body: StageBody): Promise<Lead> {
  const ended = await db.transaction().execute(async (trx) => {
    const locked = await lockLeadAndRequest(trx, advocateId, id);
    let row = locked.row;
    const from = row.stage as LeadStage;
    if (!canMove(from, body.stage)) throw stageInvalid(from, body.stage);

    if (body.stage === 'closed') {
      const end = await endLiveRequest(trx, advocateId, row, locked.request);
      row = end.row;
      const cleared = await dropOpenEvents(trx, row);
      await repo.updateLead(trx, id, {
        ...stageSet(row, 'closed'),
        closed_reason: body.reason!,
        ...cleared,
      });
      await repo.insertActivity(trx, {
        lead_id: id,
        actor_id: advocateId,
        kind: 'closed',
        data: { from, reason: body.reason },
      });
      return end.ended;
    }
    // contacted: a first contact, or a reopen of a closed lead.
    await repo.updateLead(trx, id, { ...stageSet(row, 'contacted'), closed_reason: null });
    await repo.insertActivity(trx, {
      lead_id: id,
      actor_id: advocateId,
      kind: from === 'closed' ? 'reopened' : 'stage_changed',
      data: { from, to: 'contacted' },
    });
    return null;
  });
  await announceEnded(ended);
  return loadLead(advocateId, id);
}

/** POST /v1/leads/:id/activities: Call / WhatsApp / Chat taps and notes. */
export async function logActivity(
  advocateId: string,
  id: string,
  body: ActivityBody,
): Promise<LeadActivity> {
  return db.transaction().execute(async (trx) => {
    const row = await ownLead(trx, advocateId, id, { forUpdate: true });
    const activity = await repo.insertActivity(trx, {
      lead_id: id,
      actor_id: advocateId,
      kind: body.kind,
      text: body.text ?? null,
    });
    // A first contact moves a new lead to contacted.
    if (row.stage === 'new' && (CONTACT_KINDS as readonly string[]).includes(body.kind)) {
      await repo.updateLead(trx, id, stageSet(row, 'contacted'));
      await repo.insertActivity(trx, {
        lead_id: id,
        actor_id: advocateId,
        kind: 'stage_changed',
        data: { from: 'new', to: 'contacted', by: body.kind },
      });
    }
    return toTimelineEntry<LeadActivity['kind']>(activity);
  });
}

/** Books (or moves) the lead's diary appointment and sets stage consultation (no stage check). */
async function bookTx(
  trx: Executor,
  advocateId: string,
  row: repo.LeadRow,
  body: { startsAt: Date; durationMin: number; mode: string; place?: string | null },
  actorId: string,
  extra: Record<string, unknown> = {},
  moveStage = true,
) {
  const title = `Consultation: ${row.name}`.slice(0, 200);
  let eventId = row.diary_event_id;
  if (eventId) {
    await diaryRepo.updateEvent(trx, eventId, {
      title,
      starts_at: body.startsAt,
      duration_min: body.durationMin,
      place: body.place ?? null,
    });
  } else {
    eventId = await diaryRepo.insertEvent(trx, {
      advocate_id: advocateId,
      kind: 'appointment',
      title,
      starts_at: body.startsAt,
      duration_min: body.durationMin,
      place: body.place ?? null,
      note: null,
      case_id: null,
      remind_before_min: [...DIARY_DEFAULT_OFFSETS.appointment],
    });
  }
  await syncEventReminders(trx, eventId);
  await repo.updateLead(trx, row.id, {
    ...(moveStage && stageSet(row, 'consultation')),
    consultation_at: body.startsAt,
    consultation_mode: body.mode,
    diary_event_id: eventId,
  });
  await repo.insertActivity(trx, {
    lead_id: row.id,
    actor_id: actorId,
    // A lead past this stage (e.g. quoted) only gets a line in its timeline.
    ...(moveStage
      ? { kind: 'consultation_booked' as const }
      : { kind: 'note' as const, text: 'Consultation time confirmed in the app.' }),
    data: { startsAt: body.startsAt.toISOString(), mode: body.mode, eventId, ...extra },
  });
}

// --- Module 15a: the lead behind a client's consultation request (plans/15-consultations.md) ---

/** The client_app lead for a new consultation request (same transaction). No phone, no email. */
export async function insertClientAppLead(
  trx: Executor,
  v: {
    advocateId: string;
    clientId: string;
    clientName: string;
    matterType: string;
    enquiry: string | null;
    consultationId: string;
    /** Module 15d: the open request this advocate accepted. */
    openRequestId?: string;
    area?: string;
  },
): Promise<string> {
  const leadId = await repo.insertLead(trx, {
    advocate_id: v.advocateId,
    name: v.clientName.slice(0, 120) || 'Advo360 client',
    phone_e164: null,
    email: null,
    matter_type: v.matterType,
    area: v.area ?? null,
    source: 'client_app',
    source_detail: null,
    enquiry: v.enquiry,
    client_user_id: v.clientId,
    consultation_request_id: v.consultationId,
    open_request_id: v.openRequestId ?? null,
  });
  await repo.insertActivity(trx, {
    lead_id: leadId,
    actor_id: v.clientId,
    kind: 'created',
    data: {
      source: 'client_app',
      consultationId: v.consultationId,
      ...(v.openRequestId && { openRequestId: v.openRequestId }),
    },
  });
  return leadId;
}

export type ConsultationLeadOutcome =
  | { kind: 'accepted' }
  | { kind: 'booked'; startsAt: Date; durationMin: number; mode: string; place: string | null }
  /** 15b: the booked consultation was cancelled: its diary appointment goes; the lead stays open. */
  | { kind: 'cancelled'; text: string }
  /** 15b: completed / no-show: an activity line only. */
  | { kind: 'note'; text: string; by: string }
  | {
      kind: 'closed';
      reason: 'not_a_fit' | 'lost';
      by: 'consultation_declined' | 'consultation_withdrawn' | 'consultation_expired';
      text: string;
    };

/**
 * One-way sync from a consultation request to its lead (same transaction). Only pipeline moves
 * that canMove() allows are made (a lead the advocate already moved on is left alone, with an
 * activity line for a booking). A deleted lead or no lead: nothing.
 */
export async function syncConsultationLead(
  trx: Executor,
  consultationId: string,
  outcome: ConsultationLeadOutcome,
  actorId: string | null,
): Promise<string | null> {
  const row = await repo.findLeadByConsultation(trx, consultationId);
  if (!row) return null;
  const from = row.stage as LeadStage;
  const data = { consultationId };
  if (outcome.kind === 'accepted') {
    if (from !== 'new') return row.id;
    await repo.updateLead(trx, row.id, stageSet(row, 'contacted'));
    await repo.insertActivity(trx, {
      lead_id: row.id,
      actor_id: actorId,
      kind: 'stage_changed',
      data: { from, to: 'contacted', by: 'consultation_accepted', ...data },
    });
    return row.id;
  }
  if (outcome.kind === 'booked') {
    // One diary appointment per consultation (the lead's), created or moved. The stage moves to
    // consultation only when that is a pipeline move (a quoted lead stays quoted; a closed one too).
    const move = from === 'consultation' || canMove(from, 'consultation');
    await bookTx(trx, row.advocate_id, row, outcome, actorId ?? row.advocate_id, data, move);
    return row.id;
  }
  if (outcome.kind === 'cancelled') {
    await dropEvent(trx, row.diary_event_id);
    await repo.updateLead(trx, row.id, {
      diary_event_id: null,
      consultation_at: null,
      consultation_mode: null,
    });
    await repo.insertActivity(trx, {
      lead_id: row.id,
      actor_id: actorId,
      kind: 'note',
      text: outcome.text,
      data: { by: 'consultation_cancelled', ...data },
    });
    return row.id;
  }
  if (outcome.kind === 'note') {
    await repo.insertActivity(trx, {
      lead_id: row.id,
      actor_id: actorId,
      kind: 'note',
      text: outcome.text,
      data: { by: outcome.by, ...data },
    });
    return row.id;
  }
  if (!canMove(from, 'closed')) return row.id;
  const cleared = await dropOpenEvents(trx, row);
  await repo.updateLead(trx, row.id, {
    ...stageSet(row, 'closed'),
    closed_reason: outcome.reason,
    ...cleared,
  });
  await repo.insertActivity(trx, {
    lead_id: row.id,
    actor_id: actorId,
    kind: 'closed',
    text: outcome.text,
    data: { from, reason: outcome.reason, by: outcome.by, ...data },
  });
  return row.id;
}

/** POST /v1/leads/:id/consultation: books (or moves) the diary appointment; stage consultation. */
export async function bookConsultation(
  advocateId: string,
  id: string,
  body: ConsultationBody,
): Promise<Lead> {
  await db.transaction().execute(async (trx) => {
    const row = await ownLead(trx, advocateId, id, { forUpdate: true });
    const from = row.stage as LeadStage;
    if (from !== 'consultation' && !canMove(from, 'consultation')) {
      throw stageInvalid(from, 'consultation');
    }
    // Module 15b: a client's live consultation owns the time (one source of truth).
    await assertNoLiveConsultation(
      trx,
      row,
      "This lead's time is set through the client's consultation request.",
      'POST /v1/consultations/{id}/reschedule',
    );
    await bookTx(trx, advocateId, row, body, advocateId);
  });
  return loadLead(advocateId, id);
}

/** POST /v1/leads/:id/quote: fee sent; stage quoted (repeat updates the amount). */
export async function quote(advocateId: string, id: string, body: QuoteBody): Promise<Lead> {
  await db.transaction().execute(async (trx) => {
    const row = await ownLead(trx, advocateId, id, { forUpdate: true });
    const from = row.stage as LeadStage;
    if (from !== 'quoted' && !canMove(from, 'quoted')) throw stageInvalid(from, 'quoted');
    await repo.updateLead(trx, id, {
      ...stageSet(row, 'quoted'),
      fee_quoted_paise: body.amountPaise,
    });
    await repo.insertActivity(trx, {
      lead_id: id,
      actor_id: advocateId,
      kind: 'quote_sent',
      text: body.note ?? null,
      data: { amountPaise: body.amountPaise },
    });
  });
  return loadLead(advocateId, id);
}

/**
 * POST /v1/leads/:id/convert: creates a Module 6 case with the lead's name and phone as the client
 * (createCase), the enquiry as an internal case note; the lead becomes retained. Audited.
 */
export async function convert(
  caller: Caller,
  id: string,
  body: ConvertBody,
): Promise<{ caseId: string; clientLinked: boolean; lead: Lead }> {
  let linked: string | null = null;
  const caseId = await db.transaction().execute(async (trx) => {
    const row = await ownLead(trx, caller.userId, id, { forUpdate: true });
    const from = row.stage as LeadStage;
    if (!canMove(from, 'retained')) throw stageInvalid(from, 'retained');

    const input: CreateCaseBody = {
      title: body.title ?? row.name,
      type: (body.caseType ?? row.matter_type ?? 'other') as CreateCaseBody['type'],
      courtId: body.courtId ?? null,
      client: { name: row.name, phone: row.phone_e164 },
      inviteClient: false,
    };
    const newCaseId = await createCase(trx, caller, input);
    // Module 15c: a client_app lead links the case to that client's account (the ONLY linking
    // path, decided 16/17 Dec). Never by phone/email match: linkInvitedCases stays unused.
    const linkTo = await clientToLink(trx, caller.userId, row);
    if (linkTo) {
      await trx
        .updateTable('cases')
        .set({
          client_user_id: linkTo.clientUserId,
          shared_with_client: true,
          client_linked_at: new Date(),
          client_link_consultation_id: linkTo.consultationId,
        })
        .where('id', '=', newCaseId)
        .execute();
      await insertAudit(trx, {
        actorType: 'user',
        actorId: caller.userId,
        action: 'case.client_link',
        targetType: 'case',
        targetId: newCaseId,
        ip: caller.ip,
        meta: {
          clientUserId: linkTo.clientUserId,
          leadId: row.id,
          consultationId: linkTo.consultationId,
        },
      });
      linked = linkTo.clientUserId;
    }
    if (row.enquiry) {
      await casesRepo.insertNote(trx, {
        case_id: newCaseId,
        author_id: caller.userId,
        body: encrypt(`Enquiry (from lead): ${row.enquiry}`),
        internal: true,
      });
    }
    await dropEvent(trx, row.follow_up_event_id);
    await repo.updateLead(trx, id, {
      ...stageSet(row, 'retained'),
      case_id: newCaseId,
      follow_up_event_id: null,
      follow_up_at: null,
    });
    await repo.insertActivity(trx, {
      lead_id: id,
      actor_id: caller.userId,
      kind: 'converted',
      data: { caseId: newCaseId },
    });
    await insertAudit(trx, {
      actorType: 'user',
      actorId: caller.userId,
      action: 'lead.convert',
      targetType: 'lead',
      targetId: id,
      ip: caller.ip,
      meta: { caseId: newCaseId, from },
    });
    return newCaseId;
  });
  if (linked) await notifyCaseShared(linked, caseId);
  return { caseId, clientLinked: linked !== null, lead: await loadLead(caller.userId, id) };
}

/**
 * The client account a converted lead links to, or null. Only a client_app lead whose request
 * the advocate agreed to (accepted, completed, no-show, or later cancelled), for an active client
 * account that is not blocked either way.
 */
async function clientToLink(trx: Executor, advocateId: string, row: repo.LeadRow) {
  if (row.source !== 'client_app' || !row.client_user_id || !row.consultation_request_id) {
    return null;
  }
  const ok = await trx
    .selectFrom('consultation_requests as cr')
    .innerJoin('users as u', 'u.id', 'cr.client_id')
    .select(['cr.id', 'cr.client_id'])
    .where('cr.id', '=', row.consultation_request_id)
    .where('cr.client_id', '=', row.client_user_id)
    .where('cr.advocate_id', '=', advocateId)
    .where('cr.status', 'in', ['accepted', 'completed', 'no_show', 'cancelled'])
    .where('u.role', '=', 'client')
    .where('u.status', '=', 'active')
    .where('u.deleted_at', 'is', null)
    .where('u.deletion_requested_at', 'is', null)
    .executeTakeFirst();
  if (!ok || (await isBlockedEitherWay(trx, advocateId, ok.client_id))) return null;
  return { clientUserId: ok.client_id, consultationId: ok.id };
}

/** POST /v1/leads/:id/reminder: follow-up reminder in the diary (+ lead.follow_up push); null clears. */
export async function setReminder(advocateId: string, id: string, body: ReminderBody) {
  await db.transaction().execute(async (trx) => {
    const row = await ownLead(trx, advocateId, id, { forUpdate: true });
    const stage = row.stage as LeadStage;
    if (!isOpen(stage)) {
      throw AppError.businessRule('LEAD_STAGE_INVALID', 'Follow-ups are only for open leads.', {
        from: stage,
        to: stage,
        allowed: allowedFrom(stage),
      });
    }
    if (body.at === null) {
      await dropEvent(trx, row.follow_up_event_id);
      await repo.updateLead(trx, id, { follow_up_event_id: null, follow_up_at: null });
      return;
    }
    const title = `Follow up: ${row.name}`.slice(0, 200);
    let eventId = row.follow_up_event_id;
    if (eventId) {
      await diaryRepo.updateEvent(trx, eventId, { title, starts_at: body.at });
    } else {
      eventId = await diaryRepo.insertEvent(trx, {
        advocate_id: advocateId,
        kind: 'reminder',
        title,
        starts_at: body.at,
        duration_min: null,
        place: null,
        note: null,
        case_id: null,
        remind_before_min: [...DIARY_DEFAULT_OFFSETS.reminder],
      });
    }
    await repo.updateLead(trx, id, { follow_up_event_id: eventId, follow_up_at: body.at });
    // Reminders keyed to the diary event; lead.follow_up is picked from the link.
    await syncEventReminders(trx, eventId);
    await repo.insertActivity(trx, {
      lead_id: id,
      actor_id: advocateId,
      kind: 'reminder_set',
      data: { at: body.at.toISOString(), eventId },
    });
  });
  return loadLead(advocateId, id);
}

/**
 * POST /v1/leads/:id/refer: a copy of the lead for another advocate (source referral); this one
 * is closed with `referred`. The target must be a verified advocate, active, not deleted, not
 * blocked either way (else 422 LEAD_REFER_TARGET_INVALID); not yourself (422 LEAD_REFER_SELF).
 * A live consultation request must end first (409 LEAD_HAS_CONSULTATION).
 */
export async function refer(caller: Caller, id: string, body: ReferBody): Promise<Lead> {
  if (body.advocateId === caller.userId) {
    throw AppError.businessRule('LEAD_REFER_SELF', "You can't refer a lead to yourself.");
  }
  const newLeadId = await db.transaction().execute(async (trx) => {
    const { row } = await lockLeadAndRequest(trx, caller.userId, id);
    const from = row.stage as LeadStage;
    if (!canMove(from, 'closed')) throw stageInvalid(from, 'closed');
    await assertNoLiveConsultation(
      trx,
      row,
      'This client has an open consultation request with you. End it before you refer the lead.',
    );

    const target = await repo.findReferTarget(trx, body.advocateId);
    const valid =
      target !== undefined &&
      target.role === 'advocate' &&
      target.status === 'active' &&
      target.deleted_at === null &&
      target.deletion_requested_at === null &&
      target.advocate_status === 'verified' &&
      !(await isBlockedEitherWay(trx, caller.userId, body.advocateId));
    if (!valid) {
      throw AppError.businessRule(
        'LEAD_REFER_TARGET_INVALID',
        'You can refer a lead only to a verified advocate.',
      );
    }

    const me = await trx
      .selectFrom('users as u')
      .leftJoin('advocate_profiles as ap', 'ap.user_id', 'u.id')
      .select(['u.full_name', 'ap.roll_name'])
      .where('u.id', '=', caller.userId)
      .executeTakeFirst();
    const referrer = me?.full_name ?? me?.roll_name ?? null;

    const copyId = await repo.insertLead(trx, {
      advocate_id: body.advocateId,
      name: row.name,
      phone_e164: row.phone_e164,
      email: row.email,
      matter_type: row.matter_type,
      area: row.area,
      source: 'referral',
      source_detail: referrer ? advocateLabel(referrer).slice(0, 120) : null,
      enquiry: row.enquiry,
      referred_from_lead_id: row.id,
    });
    await repo.insertActivity(trx, {
      lead_id: copyId,
      actor_id: caller.userId,
      kind: 'created',
      text: body.note ?? null,
      data: { source: 'referral', referredBy: caller.userId },
    });

    const cleared = await dropOpenEvents(trx, row);
    await repo.updateLead(trx, id, {
      ...stageSet(row, 'closed'),
      closed_reason: 'referred',
      ...cleared,
    });
    await repo.insertActivity(trx, {
      lead_id: id,
      actor_id: caller.userId,
      kind: 'referred',
      text: body.note ?? null,
      data: { toAdvocateId: body.advocateId, leadId: copyId },
    });
    await insertAudit(trx, {
      actorType: 'user',
      actorId: caller.userId,
      action: 'lead.refer',
      targetType: 'lead',
      targetId: id,
      ip: caller.ip,
      meta: { toAdvocateId: body.advocateId, newLeadId: copyId },
    });
    return copyId;
  });

  // After commit: the target's bell + badge. Generic text only (catalog), ids only in data.
  await notify('lead.new', {
    recipients: [body.advocateId],
    data: { leadId: newLeadId },
    dedupeKey: `lead.new:${newLeadId}`,
  });
  publish(`user:${body.advocateId}`, 'me:changed', { fields: ['counts'] });
  return loadLead(caller.userId, id);
}

/**
 * DELETE /v1/leads/:id: soft delete, restorable for 30 days. Ends the client's live consultation
 * request, like closing (a restore does not bring it back).
 */
export async function deleteLead(advocateId: string, id: string): Promise<void> {
  const ended = await db.transaction().execute(async (trx) => {
    const locked = await lockLeadAndRequest(trx, advocateId, id);
    const end = await endLiveRequest(trx, advocateId, locked.row, locked.request);
    const cleared = await dropOpenEvents(trx, end.row);
    await repo.updateLead(trx, id, { ...cleared, deleted_at: new Date() });
    return end.ended;
  });
  await announceEnded(ended);
}

/** POST /v1/leads/:id/restore: within 30 days of the delete; later → 404. */
export async function restoreLead(advocateId: string, id: string): Promise<Lead> {
  await db.transaction().execute(async (trx) => {
    const row = await repo.findOwnLead(trx, advocateId, id, {
      state: 'restorable',
      forUpdate: true,
    });
    if (!row) throw leadNotFound();
    await repo.updateLead(trx, id, { deleted_at: null });
  });
  return loadLead(advocateId, id);
}
