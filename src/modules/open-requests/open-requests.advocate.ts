import { sql } from 'kysely';
import { NEARBY } from '../../config/nearby.js';
import { OPEN_REQUESTS } from '../../config/open-requests.js';
import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import type { LatLng } from '../../lib/geo.js';
import { publish } from '../../realtime/publish.js';
import { matchPoint } from '../advocates/locations.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import { openConsultationThread } from '../chat/chat.threads.js';
import { changed as consultationChanged } from '../consultations/consultations.lead.js';
import { balanceOf, creditsChanged, moveCredits } from '../credits/credits.service.js';
import { avatarUrlFor } from '../files/files.service.js';
import { insertClientAppLead, syncConsultationLead } from '../leads/leads.service.js';
import { notify } from '../notifications/notify.js';
import {
  requestChanged,
  requestConflict,
  requestNotFound,
  statusNow,
} from './open-requests.client.js';
import * as repo from './open-requests.repo.js';
import type {
  AcceptBody,
  AcceptedQuery,
  FeedQuery,
  RequestCard,
  UnlockedRequest,
} from './open-requests.schemas.js';

/**
 * Open client requests, the advocate's side (plans/15d-open-requests.md). Verified advocates only.
 *
 * Matching is like Nearby: my live location (sharing on, under 30 minutes old), else my chamber.
 * Before accepting, an answer never has the client's id, name, photo or exact position: `toCard`
 * and `toUnlocked` are two serializers, never one object with fields taken out.
 */
const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());
const CLIENT_FALLBACK = 'Advo360 client';

function toCard(r: repo.CardRow): RequestCard {
  return {
    id: r.id,
    matterType: r.matter_type as RequestCard['matterType'],
    description: r.description,
    areaText: r.area_text,
    urgency: r.urgency as RequestCard['urgency'],
    preferredMode: r.preferred_mode as RequestCard['preferredMode'],
    distanceKm: r.km,
    postedAt: iso(r.created_at)!,
    expiresAt: iso(r.expires_at)!,
    status: statusNow(r),
    acceptCount: r.accept_count,
    maxAccepts: r.max_accepts,
    costCredits: r.cost_credits,
    myState: (r.my_state ?? 'new') as RequestCard['myState'],
  };
}

async function toUnlocked(r: repo.UnlockedRow): Promise<UnlockedRequest> {
  return {
    ...toCard(r),
    client: {
      id: r.client_id,
      name: r.client_name ?? CLIENT_FALLBACK,
      photoUrl: await avatarUrlFor(r.client_avatar),
    },
    chatThreadId: r.chat_thread_id,
    consultationId: r.consultation_id,
    leadId: r.lead_id,
    creditsPaid: r.credits_paid ?? 0,
    acceptedAt: iso(r.accepted_at)!,
    refundedAt: iso(r.refunded_at),
  };
}

// ---------------------------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------------------------

const isTime = (v: string | null) => v !== null && !Number.isNaN(Date.parse(v));
const isKm = (v: string | null) => v !== null && /^\d{1,5}$/.test(v);
const POSTED_HOURS = { '24h': 24, '3d': 72, '7d': 168 } as const;

/** GET /v1/open-requests/feed */
export async function feed(me: string, q: FeedQuery) {
  const at = await matchPoint(db, me);
  if (!at && !q.hidden) return { items: [], nextCursor: null, locationNeeded: true };
  const byDistance = q.sort === 'distance' && at !== null;
  const c = q.cursor
    ? decodeCursor(q.cursor, [byDistance ? isKm : isTime, isUuidValue])
    : undefined;
  const base = repo
    .forAdvocate(db, me, at)
    .where(repo.openFor(me))
    .where(sql<boolean>`(coalesce(s.state, 'new') = 'hidden') = ${q.hidden}::boolean`)
    // Hidden ones are listed at any distance, so one never gets lost.
    .$if(!q.hidden && at !== null, (qb) => qb.where(repo.within(at!, q.radiusKm)))
    .$if(q.matterType !== undefined, (qb) => qb.where('r.matter_type', 'in', q.matterType!))
    .$if(q.urgency !== undefined, (qb) => qb.where('r.urgency', '=', q.urgency!))
    .$if(q.postedWithin !== undefined, (qb) =>
      qb.where(
        'r.created_at',
        '>',
        new Date(Date.now() - POSTED_HOURS[q.postedWithin!] * 3600_000),
      ),
    );
  const rows = await db
    .selectFrom(base.as('d'))
    .selectAll()
    .$if(c !== undefined && byDistance, (qb) =>
      qb.where(sql<boolean>`(d.km, d.id) > (${c![0]}::int, ${c![1]}::uuid)`),
    )
    .$if(c !== undefined && !byDistance, (qb) =>
      qb.where(sql<boolean>`(d.created_at, d.id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .$if(byDistance, (qb) => qb.orderBy('d.km').orderBy('d.id'))
    .$if(!byDistance, (qb) => qb.orderBy('d.created_at', 'desc').orderBy('d.id', 'desc'))
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: page.map(toCard),
    nextCursor:
      rows.length > q.limit && last
        ? encodeCursor([byDistance ? String(last.km) : last.created_text, last.id])
        : null,
    locationNeeded: at === null,
  };
}

/** GET /v1/open-requests/home: the carousel (newest within 10 km) and my credits. */
export async function home(me: string) {
  const at = await matchPoint(db, me);
  const creditBalance = await balanceOf(db, me);
  if (!at) return { items: [], total: 0, creditBalance, locationNeeded: true };
  const { items } = await feed(me, {
    radiusKm: OPEN_REQUESTS.homeRadiusKm,
    hidden: false,
    sort: 'newest',
    limit: OPEN_REQUESTS.homeItems,
  });
  const matching = repo
    .forAdvocate(db, me, at)
    .where(repo.openFor(me))
    .where(sql<boolean>`coalesce(s.state, 'new') <> 'hidden'`)
    .where(repo.within(at, OPEN_REQUESTS.homeRadiusKm))
    .limit(NEARBY.totalCap);
  const row = await db
    .selectFrom(matching.as('d'))
    .select(sql<string>`count(*)`.as('n'))
    .executeTakeFirstOrThrow();
  return { items, total: Number(row.n), creditBalance, locationNeeded: false };
}

/** GET /v1/open-requests/accepted: the ones I accepted, latest accept first, also ended ones. */
export async function listAccepted(me: string, q: AcceptedQuery) {
  const c = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : undefined;
  const rows = await repo
    .unlocked(db, me, await matchPoint(db, me))
    .$if(c !== undefined, (qb) =>
      qb.where(sql<boolean>`(s.accepted_at, r.id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('s.accepted_at', 'desc')
    .orderBy('r.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: await Promise.all(page.map(toUnlocked)),
    nextCursor: rows.length > q.limit && last ? encodeCursor([last.accepted_text, last.id]) : null,
  };
}

// ---------------------------------------------------------------------------------------------
// One request
// ---------------------------------------------------------------------------------------------

/** One I may act on: open for me, and near enough or already opened before. */
async function findOpen(executor: Executor, me: string, id: string, at: LatLng | null) {
  return repo
    .forAdvocate(executor, me, at)
    .where('r.id', '=', id)
    .where(repo.openFor(me))
    .where((eb) => eb.or([eb('s.state', 'is not', null), reachable(at)]))
    .executeTakeFirst();
}
const reachable = (at: LatLng | null) =>
  at ? repo.within(at, Math.max(...NEARBY.radiusOptionsKm)) : sql<boolean>`false`;

async function view(me: string, id: string): Promise<RequestCard | UnlockedRequest> {
  const at = await matchPoint(db, me);
  const mine = await repo.unlocked(db, me, at).where('r.id', '=', id).executeTakeFirst();
  if (mine) return toUnlocked(mine);
  const row = await findOpen(db, me, id, at);
  if (!row) throw requestNotFound();
  return toCard(row);
}

/** GET /v1/open-requests/:id: the short view, or the full one after accepting. */
export async function getForAdvocate(me: string, id: string) {
  const out = await view(me, id);
  if (out.myState !== 'new') return out;
  await repo.markSeen(db, id, me);
  return { ...out, myState: 'seen' as const };
}

/** hide / unhide / dismiss. Doing it twice gives the same answer. */
async function setState(me: string, id: string, state: 'hidden' | 'seen' | 'dismissed') {
  const current = await repo.myState(db, id, me);
  if (current === 'accepted') throw requestConflict('accepted');
  if (current === 'dismissed' && state === 'dismissed') return;
  const row = await findOpen(db, me, id, await matchPoint(db, me));
  if (!row) throw requestNotFound();
  // An accept at the same moment wins.
  if (!(await repo.setState(db, id, me, state))) throw requestConflict('accepted');
}

export async function hide(me: string, id: string) {
  await setState(me, id, 'hidden');
  return view(me, id);
}
export async function unhide(me: string, id: string) {
  await setState(me, id, 'seen');
  return view(me, id);
}
export async function dismiss(me: string, id: string): Promise<void> {
  await setState(me, id, 'dismissed');
}

// ---------------------------------------------------------------------------------------------
// Accept: pay + unlock + lead + chat, in one transaction
// ---------------------------------------------------------------------------------------------

const inContactError = () =>
  AppError.conflict('ALREADY_IN_CONTACT', 'You are already in contact with this client.');

/**
 * Everything below happens in the caller's transaction, always locking in this order: the request
 * row, then the credit account. Advocates accepting the same request wait in line on the request;
 * two accepts by one advocate wait on the account. Accepting again returns null and costs nothing.
 */
async function acceptTx(trx: Executor, me: string, id: string, body: AcceptBody) {
  const r = await repo.lockRequest(trx, id);
  if (!r) throw requestNotFound();
  const state = await repo.myState(trx, id, me);
  // Blocked either way, or the client's account is gone → 404, like everywhere.
  const visible = await repo.forAdvocate(trx, me, null).where('r.id', '=', id).executeTakeFirst();
  if (!visible || state === 'dismissed') throw requestNotFound();
  if (state === 'accepted') return null;
  if (state === null) {
    const at = await matchPoint(trx, me);
    const near = await repo
      .forAdvocate(trx, me, at)
      .where('r.id', '=', id)
      .where(reachable(at))
      .executeTakeFirst();
    if (!near) throw requestNotFound();
  }
  const status = statusNow(r);
  if (status === 'full' || (status === 'open' && r.accept_count >= r.max_accepts)) {
    throw AppError.conflict(
      'OPEN_REQUEST_FULL',
      `${r.max_accepts} advocates already accepted this request. You were not charged.`,
      { maxAccepts: r.max_accepts },
    );
  }
  if (status !== 'open') throw requestConflict(status);
  const talking = await repo
    .forAdvocate(trx, me, null)
    .where('r.id', '=', id)
    .where(repo.inContact(me))
    .executeTakeFirst();
  if (talking) throw inContactError();
  if (body.credits !== r.cost_credits) {
    throw AppError.conflict('PRICE_CHANGED', 'The cost of this request changed.', {
      costCredits: r.cost_credits,
    });
  }
  if (r.cost_credits > 0) {
    const balance = await moveCredits(trx, {
      advocateId: me,
      delta: -r.cost_credits,
      kind: 'accept',
      opKey: `accept:${id}:${me}`,
      ref: { type: 'open_request', id },
    });
    if (balance === null) throw new Error('accept already in the ledger without its state row');
  }

  // A normal consultation request that is already accepted: booking, reminders, the client's home
  // and "convert to case" work from here like for a direct request.
  const now = new Date();
  const consultation = await trx
    .insertInto('consultation_requests')
    .values({
      client_id: r.client_id,
      advocate_id: me,
      matter_type: r.matter_type,
      description: r.description,
      preferred_mode: r.preferred_mode,
      status: 'accepted',
      responded_at: now,
      open_request_id: id,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const client = await trx
    .selectFrom('users')
    .select('full_name')
    .where('id', '=', r.client_id)
    .executeTakeFirstOrThrow();
  await insertClientAppLead(trx, {
    advocateId: me,
    clientId: r.client_id,
    clientName: client.full_name ?? '',
    matterType: r.matter_type,
    enquiry: r.description,
    consultationId: consultation.id,
    openRequestId: id,
    area: r.area_text,
  });
  await syncConsultationLead(trx, consultation.id, { kind: 'accepted' }, me);
  const threadId = await openConsultationThread(
    trx,
    { consultationId: consultation.id, clientId: r.client_id, advocateId: me },
    'Request accepted',
  );
  await trx
    .insertInto('open_request_advocates')
    .values({
      request_id: id,
      advocate_id: me,
      state: 'accepted',
      consultation_id: consultation.id,
      credits_paid: r.cost_credits,
      accepted_at: now,
    })
    .onConflict((oc) =>
      oc.columns(['request_id', 'advocate_id']).doUpdateSet({
        state: 'accepted',
        consultation_id: consultation.id,
        credits_paid: r.cost_credits,
        accepted_at: now,
        updated_at: now,
      }),
    )
    .execute();
  const full = r.accept_count + 1 >= r.max_accepts;
  await trx
    .updateTable('open_requests')
    .set({ accept_count: r.accept_count + 1, ...(full && { status: 'full' }), updated_at: now })
    .where('id', '=', id)
    .execute();
  return {
    clientId: r.client_id,
    consultationId: consultation.id,
    threadId,
    status: full ? ('full' as const) : ('open' as const),
  };
}

/** POST /v1/open-requests/:id/accept. `created: false` when I had already accepted it. */
export async function accept(me: string, id: string, body: AcceptBody) {
  const done = await db.transaction().execute((trx) => acceptTx(trx, me, id, body));
  if (done) {
    creditsChanged(me);
    await requestChanged(id, done.clientId, done.status);
    consultationChanged(done.consultationId, done.clientId, me, 'accepted');
    for (const u of [done.clientId, me]) {
      publish(`user:${u}`, 'chat:thread', { threadId: done.threadId });
    }
    // Only this push for an accept (not also consultation.accepted).
    await notify('open_request.accepted', {
      recipients: [done.clientId],
      data: { requestId: id, threadId: done.threadId },
      dedupeKey: `open_request.accepted:${id}:${me}`,
    });
  }
  return { request: (await view(me, id)) as UnlockedRequest, created: done !== null };
}
