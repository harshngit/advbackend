import { sql } from 'kysely';
import { RETENTION } from '../../config/retention.js';
import { db } from '../../db/kysely.js';
import { hmacHex } from '../../lib/crypto.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { istDateTimeToUtc, addCalendarDays } from '../../lib/istDate.js';
import { logger } from '../../lib/logger.js';
import { containsPattern } from '../../lib/search.js';
import { insertAudit } from '../audit/audit.repo.js';
import { notifyAdmins } from '../notifications/admin-notify.js';
import type {
  AdminContactQuery,
  ContactBody,
  ContactDetail,
  ContactListItem,
  UpdateContactBody,
} from './website.schemas.js';

/**
 * Website contact form (POST /v1/public/contact) and its admin inbox. The message text and the
 * phone number are never logged; the client IP is stored only as a keyed hash.
 */
export interface Actor {
  adminId: string;
  ip: string | null;
}

const PREVIEW_CHARS = 140;
const USER_AGENT_MAX = 300;
const iso = (d: Date | string) => new Date(d).toISOString();
const isTime = (v: string | null) => v !== null && !Number.isNaN(Date.parse(v));
const notFound = () => AppError.notFound('Contact submission not found.');

export const hashIp = (ip: string | null | undefined) => (ip ? hmacHex('contact_ip', ip) : null);

/** Saves one submission and alerts the admins. A filled honeypot saves nothing (looks the same). */
export async function submitContact(
  b: ContactBody,
  meta: { ip: string | null; userAgent: string | null },
): Promise<void> {
  if (b.website && b.website.trim() !== '') {
    logger.info('contact form: honeypot filled, not saved');
    return;
  }
  const row = await db
    .insertInto('contact_submissions')
    .values({
      sender_type: b.senderType,
      name: b.name,
      phone: b.phone,
      email: b.email ?? null,
      city: b.city ?? null,
      message: b.message,
      consent_at: sql<Date>`now()`,
      ip_hash: hashIp(meta.ip),
      user_agent: meta.userAgent
        ? Array.from(meta.userAgent).slice(0, USER_AGENT_MAX).join('')
        : null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  logger.info({ submissionId: row.id }, 'contact form: submission saved');
  // Ids only: no name, email, phone or message text in the alert.
  await notifyAdmins('contact.new', { data: { submissionId: row.id } });
}

function base() {
  return db
    .selectFrom('contact_submissions as c')
    .leftJoin('admin_users as a', 'a.id', 'c.handled_by')
    .select([
      'c.id',
      'c.sender_type',
      'c.name',
      'c.phone',
      'c.email',
      'c.city',
      'c.message',
      'c.consent_at',
      'c.status',
      'c.internal_note',
      'c.user_agent',
      'c.handled_by',
      'c.handled_at',
      'c.created_at',
      'c.updated_at',
      'a.name as handled_by_name',
      sql<string>`c.created_at::text`.as('created_text'),
    ]);
}
type Row = Awaited<ReturnType<ReturnType<typeof base>['executeTakeFirstOrThrow']>>;

const preview = (text: string) => {
  const cps = Array.from(text.replace(/\s+/g, ' ').trim());
  return cps.length > PREVIEW_CHARS ? `${cps.slice(0, PREVIEW_CHARS - 1).join('')}…` : cps.join('');
};

function toItem(r: Row): ContactListItem {
  return {
    id: r.id,
    senderType: r.sender_type as ContactListItem['senderType'],
    name: r.name,
    phone: r.phone,
    email: r.email,
    city: r.city,
    messagePreview: preview(r.message),
    status: r.status as ContactListItem['status'],
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function toDetail(r: Row): ContactDetail {
  const { messagePreview: _p, ...item } = toItem(r);
  return {
    ...item,
    message: r.message,
    consentAt: iso(r.consent_at),
    internalNote: r.internal_note,
    userAgent: r.user_agent,
    handledBy: r.handled_by ? { id: r.handled_by, name: r.handled_by_name ?? '' } : null,
    handledAt: r.handled_at ? iso(r.handled_at) : null,
  };
}

/** GET /v1/admin/contact-submissions: newest first. q matches the name, email or mobile. */
export async function listSubmissions(q: AdminContactQuery) {
  const c = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : undefined;
  if (q.from && q.to && q.from > q.to) {
    throw AppError.validation([
      { location: 'query', path: 'from', message: 'from must be on or before to.', code: 'custom' },
    ]);
  }
  const found = await base()
    .$if(q.status !== undefined, (qb) => qb.where('c.status', '=', q.status!))
    .$if(q.from !== undefined, (qb) =>
      qb.where('c.created_at', '>=', istDateTimeToUtc(q.from!, '00:00')),
    )
    .$if(q.to !== undefined, (qb) =>
      qb.where('c.created_at', '<', istDateTimeToUtc(addCalendarDays(q.to!, 1), '00:00')),
    )
    .$if(q.q !== undefined, (qb) =>
      qb.where((eb) =>
        eb.or([
          eb('c.name', 'ilike', containsPattern(q.q!)),
          eb('c.email', 'ilike', containsPattern(q.q!)),
          eb('c.phone', 'like', containsPattern(q.q!.replace(/[\s-]/g, ''))),
        ]),
      ),
    )
    .$if(c !== undefined, (qb) =>
      qb.where(sql<boolean>`(c.created_at, c.id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('c.created_at', 'desc')
    .orderBy('c.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = found.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: page.map(toItem),
    nextCursor: found.length > q.limit && last ? encodeCursor([last.created_text, last.id]) : null,
  };
}

export async function getSubmission(id: string): Promise<ContactDetail> {
  const r = await base().where('c.id', '=', id).executeTakeFirst();
  if (!r) throw notFound();
  return toDetail(r);
}

/** PATCH /v1/admin/contact-submissions/:id: status and/or the internal note. Audited (no text). */
export async function updateSubmission(
  id: string,
  b: UpdateContactBody,
  actor: Actor,
): Promise<ContactDetail> {
  await db.transaction().execute(async (trx) => {
    const cur = await trx
      .selectFrom('contact_submissions')
      .select(['id', 'status', 'internal_note'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!cur) throw notFound();
    await trx
      .updateTable('contact_submissions')
      .set({
        ...(b.status !== undefined && { status: b.status }),
        ...(b.internalNote !== undefined && { internal_note: b.internalNote }),
        handled_by: actor.adminId,
        handled_at: sql<Date>`now()`,
        updated_at: sql<Date>`now()`,
      })
      .where('id', '=', id)
      .execute();
    await insertAudit(trx, {
      actorType: 'admin',
      actorId: actor.adminId,
      action: 'contact_submission.update',
      targetType: 'contact_submission',
      targetId: id,
      ip: actor.ip,
      meta: {
        ...(b.status !== undefined && { from: cur.status, to: b.status }),
        ...(b.internalNote !== undefined && { noteChanged: b.internalNote !== cur.internal_note }),
      },
    });
  });
  return getSubmission(id);
}

// ------------------------------------------------------------------------------------- purge

const spamCutoff = () => sql<Date>`now() - make_interval(days => ${RETENTION.contactSpamDays})`;
const otherCutoff = () =>
  sql<Date>`now() - make_interval(months => ${RETENTION.contactSubmissionsMonths})`;

/** purge.contact_submissions: spam after 30 days, the rest after 24 months (from submission). */
export async function countContactToPurge() {
  const r = await db
    .selectFrom('contact_submissions')
    .select([
      sql<string>`count(*) filter (where status = 'spam' and created_at < ${spamCutoff()})`.as(
        'spam',
      ),
      sql<string>`count(*) filter (where status <> 'spam' and created_at < ${otherCutoff()})`.as(
        'other',
      ),
    ])
    .executeTakeFirstOrThrow();
  return { wouldDeleteSpam: Number(r.spam), wouldDeleteOther: Number(r.other) };
}

export async function purgeContactSubmissions() {
  const spam = await db
    .deleteFrom('contact_submissions')
    .where('status', '=', 'spam')
    .where('created_at', '<', spamCutoff())
    .executeTakeFirst();
  const other = await db
    .deleteFrom('contact_submissions')
    .where('status', '<>', 'spam')
    .where('created_at', '<', otherCutoff())
    .executeTakeFirst();
  return { deletedSpam: Number(spam.numDeletedRows), deletedOther: Number(other.numDeletedRows) };
}
