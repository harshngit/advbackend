import { sql, type Selectable } from 'kysely';
import { RETENTION } from '../../config/retention.js';
import type { Leads } from '../../db/types.js';
import type { Executor } from '../auth/auth.repo.js';
import type { LeadStage } from './lead-stage.js';

/** Leads (spec-v2 §5, plans/12-leads.md). Every query is scoped by the owning advocate. */

export type LeadRow = Selectable<Leads>;

const restorableSince = sql<Date>`now() - make_interval(days => ${RETENTION.deletedLeadsDays})`;

export async function insertLead(
  db: Executor,
  values: {
    advocate_id: string;
    name: string;
    phone_e164: string | null;
    email: string | null;
    matter_type: string | null;
    area: string | null;
    source: string;
    source_detail: string | null;
    enquiry: string | null;
    referred_from_lead_id?: string | null;
    client_user_id?: string | null;
    consultation_request_id?: string | null;
    open_request_id?: string | null;
  },
): Promise<string> {
  const row = await db.insertInto('leads').values(values).returning('id').executeTakeFirstOrThrow();
  return row.id;
}

/**
 * The advocate's lead: `live` (not deleted) or `restorable` (deleted within the restore window).
 * Anything else (another advocate's, missing, past the window) → undefined → 404.
 */
export async function findOwnLead(
  db: Executor,
  advocateId: string,
  id: string,
  options: { state?: 'live' | 'restorable'; forUpdate?: boolean } = {},
): Promise<LeadRow | undefined> {
  let q = db
    .selectFrom('leads')
    .selectAll()
    .where('id', '=', id)
    .where('advocate_id', '=', advocateId);
  q =
    options.state === 'restorable'
      ? q.where('deleted_at', 'is not', null).where('deleted_at', '>', restorableSince)
      : q.where('deleted_at', 'is', null);
  if (options.forUpdate) q = q.forUpdate();
  return q.executeTakeFirst();
}

/** Module 15a: the live (not deleted) lead behind a consultation request, locked. */
export async function findLeadByConsultation(
  db: Executor,
  consultationId: string,
): Promise<LeadRow | undefined> {
  return db
    .selectFrom('leads')
    .selectAll()
    .where('consultation_request_id', '=', consultationId)
    .where('deleted_at', 'is', null)
    .forUpdate()
    .executeTakeFirst();
}

/** Module 15b: the lead's consultation request while it is live (pending, proposed, accepted). */
export async function findLiveConsultation(db: Executor, consultationId: string | null) {
  if (!consultationId) return undefined;
  return db
    .selectFrom('consultation_requests')
    .select(['id', 'status'])
    .where('id', '=', consultationId)
    .where('status', 'in', ['pending', 'proposed', 'accepted'])
    .executeTakeFirst();
}

export type LeadUpdate = Partial<{
  name: string;
  phone_e164: string | null;
  email: string | null;
  matter_type: string | null;
  area: string | null;
  source_detail: string | null;
  enquiry: string | null;
  stage: LeadStage;
  stage_changed_at: Date;
  fee_quoted_paise: number | null;
  consultation_at: Date | null;
  consultation_mode: string | null;
  diary_event_id: string | null;
  follow_up_at: Date | null;
  follow_up_event_id: string | null;
  case_id: string | null;
  closed_reason: string | null;
  deleted_at: Date | null;
}>;

export async function updateLead(db: Executor, id: string, set: LeadUpdate): Promise<void> {
  await db.updateTable('leads').set(set).where('id', '=', id).execute();
}

export interface LeadListFilters {
  advocateId: string;
  stages: LeadStage[] | null;
  /** ILIKE pattern for name / enquiry / area / source detail. */
  pattern?: string;
  /** ILIKE pattern on the phone digits (set when q has 4+ digits). */
  phonePattern?: string;
  source?: string;
  origin?: 'direct' | 'open_request';
  matterType?: string;
  /** "Recently deleted": deleted within the restore window, newest delete first. */
  deleted?: boolean;
  /** Live list: (received_at, id) of the last item; deleted list: (deleted_at, id). */
  after?: { at: string; id: string };
  limit: number;
}

/** GET /v1/leads: newest received first (deleted list: newest delete first), ties by id. */
export async function listLeads(db: Executor, f: LeadListFilters): Promise<LeadRow[]> {
  let q = db.selectFrom('leads').selectAll().where('advocate_id', '=', f.advocateId);
  q = f.deleted
    ? q.where('deleted_at', 'is not', null).where('deleted_at', '>', restorableSince)
    : q.where('deleted_at', 'is', null);
  if (f.stages) q = q.where('stage', 'in', f.stages);
  if (f.source) q = q.where('source', '=', f.source);
  if (f.origin) {
    q = q
      .where('source', '=', 'client_app')
      .where('open_request_id', f.origin === 'direct' ? 'is' : 'is not', null);
  }
  if (f.matterType) q = q.where('matter_type', '=', f.matterType);
  if (f.pattern) {
    const p = f.pattern;
    const phone = f.phonePattern;
    q = q.where((eb) =>
      eb.or([
        eb('name', 'ilike', p),
        eb('enquiry', 'ilike', p),
        eb('area', 'ilike', p),
        eb('source_detail', 'ilike', p),
        ...(phone ? [eb('phone_e164', 'ilike', phone)] : []),
      ]),
    );
  }
  const orderCol = f.deleted ? 'deleted_at' : 'received_at';
  if (f.after) {
    q = q.where(
      sql<boolean>`(${sql.ref(orderCol)}, id) < (${f.after.at}::timestamptz, ${f.after.id}::uuid)`,
    );
  }
  return q
    .orderBy(orderCol, 'desc')
    .orderBy('id', 'desc')
    .limit(f.limit + 1)
    .execute();
}

/** GET /v1/leads/summary: counts per stage and fees waiting (leads now in `quoted`). */
export async function summary(db: Executor, advocateId: string) {
  return db
    .selectFrom('leads')
    .select([
      'stage',
      sql<string>`count(*)`.as('n'),
      sql<string>`coalesce(sum(fee_quoted_paise), 0)`.as('fees'),
    ])
    .where('advocate_id', '=', advocateId)
    .where('deleted_at', 'is', null)
    .groupBy('stage')
    .execute();
}

export async function insertActivity(
  db: Executor,
  values: {
    lead_id: string;
    actor_id: string | null;
    kind: string;
    text?: string | null;
    data?: Record<string, unknown>;
  },
) {
  return db
    .insertInto('lead_activities')
    .values({
      lead_id: values.lead_id,
      actor_id: values.actor_id,
      kind: values.kind,
      text: values.text ?? null,
      data: JSON.stringify(values.data ?? {}),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function listActivities(db: Executor, leadId: string, limit: number) {
  return db
    .selectFrom('lead_activities')
    .selectAll()
    .where('lead_id', '=', leadId)
    .orderBy('at', 'desc')
    .orderBy('id', 'desc')
    .limit(limit)
    .execute();
}

/**
 * A referral target: any user id → its account + advocate status (undefined when no such user).
 * The service decides (verified, active, not deleted).
 */
export async function findReferTarget(db: Executor, userId: string) {
  return db
    .selectFrom('users as u')
    .leftJoin('advocate_profiles as ap', 'ap.user_id', 'u.id')
    .select([
      'u.id',
      'u.role',
      'u.status',
      'u.deleted_at',
      'u.deletion_requested_at',
      'u.full_name',
      'ap.status as advocate_status',
    ])
    .where('u.id', '=', userId)
    .executeTakeFirst();
}

/**
 * Diary hook (plans/12-leads.md §d): the diary event is the source of truth for the times. A Diary
 * edit copies the new start into the lead; a Diary delete clears it (the FK then sets the link null).
 */
export async function syncLeadFromEvent(
  db: Executor,
  eventId: string,
  startsAt: Date | null,
): Promise<void> {
  await db
    .updateTable('leads')
    .set({ consultation_at: startsAt })
    .where('diary_event_id', '=', eventId)
    .execute();
  await db
    .updateTable('leads')
    .set({ follow_up_at: startsAt })
    .where('follow_up_event_id', '=', eventId)
    .execute();
}

// --- Retention ----------------------------------------------------------------------------------

const deletedDue = sql<Date>`now() - make_interval(days => ${RETENTION.deletedLeadsDays})`;
const closedDue = sql<Date>`now() - make_interval(months => ${RETENTION.closedLeadsMonths})`;

/**
 * Ended leads for retention: closed ones, and retained ones whose case no longer exists (a
 * retained lead is kept while its case exists; decided 16 Dec).
 */
const endedSql = sql<boolean>`(stage = 'closed' or (stage = 'retained' and case_id is null))`;

/** What purge.leads would delete: deleted past the restore window; ended for 24 months. */
export async function countLeadsToPurge(db: Executor) {
  const row = await db
    .selectFrom('leads')
    .select([
      sql<string>`count(*) filter (where deleted_at is not null and deleted_at <= ${deletedDue})`.as(
        'deleted',
      ),
      sql<string>`count(*) filter (where deleted_at is null and ${endedSql} and stage_changed_at <= ${closedDue})`.as(
        'closed',
      ),
    ])
    .executeTakeFirstOrThrow();
  return { deleted: Number(row.deleted), closed: Number(row.closed) };
}

/** Hard delete (activities cascade). Returns the counts deleted. */
export async function purgeLeads(db: Executor) {
  const deleted = await db
    .deleteFrom('leads')
    .where('deleted_at', 'is not', null)
    .where('deleted_at', '<=', deletedDue)
    .executeTakeFirst();
  const closed = await db
    .deleteFrom('leads')
    .where('deleted_at', 'is', null)
    .where(endedSql)
    .where('stage_changed_at', '<=', closedDue)
    .executeTakeFirst();
  return { deleted: Number(deleted.numDeletedRows), closed: Number(closed.numDeletedRows) };
}
