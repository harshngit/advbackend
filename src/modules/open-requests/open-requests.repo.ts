import { sql } from 'kysely';
import { NEARBY } from '../../config/nearby.js';
import { notBlockedSql } from '../../lib/blocks.js';
import { pointSql, type LatLng } from '../../lib/geo.js';
import type { Executor } from '../auth/auth.repo.js';

/** Module 15d data access (plans/15d-open-requests.md). Coordinates never leave this file. */

/** The ~1 km grid of Module 14: the exact point is never stored. */
const snap = (v: number) => +(Math.round(v / NEARBY.gridDeg) * NEARBY.gridDeg).toFixed(6);
export const snappedPoint = (p: LatLng) => pointSql({ lat: snap(p.lat), lng: snap(p.lng) });

export async function lockRequest(trx: Executor, id: string) {
  return trx
    .selectFrom('open_requests')
    .selectAll()
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
}
export type RequestRow = NonNullable<Awaited<ReturnType<typeof lockRequest>>>;

export async function lockClient(trx: Executor, clientId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`open-requests:${clientId}`}, 0))`.execute(
    trx,
  );
}

/** Advocates who accepted, first one first. */
export async function listAccepts(db: Executor, requestId: string) {
  return db
    .selectFrom('open_request_advocates as s')
    .leftJoin('consultation_requests as c', 'c.id', 's.consultation_id')
    .select(['s.advocate_id', 's.consultation_id', 's.accepted_at', 's.credits_paid'])
    .select(['s.refunded_at', 'c.chat_thread_id'])
    .where('s.request_id', '=', requestId)
    .where('s.state', '=', 'accepted')
    .orderBy('s.accepted_at')
    .orderBy('s.advocate_id')
    .execute();
}

export async function myState(db: Executor, requestId: string, advocateId: string) {
  const row = await db
    .selectFrom('open_request_advocates')
    .select('state')
    .where('request_id', '=', requestId)
    .where('advocate_id', '=', advocateId)
    .executeTakeFirst();
  return (row?.state ?? null) as 'seen' | 'hidden' | 'dismissed' | 'accepted' | null;
}

const clientActive = sql<boolean>`(
  u.status = 'active' and u.deleted_at is null and u.deletion_requested_at is null)`;

/** Requests with their client and the caller's own state, as one advocate sees them. */
export function forAdvocate(db: Executor, me: string, at: LatLng | null) {
  const km = at
    ? sql<number | null>`greatest(1, ceil(ST_Distance(r.location, ${pointSql(at)}) / 1000.0))::int`
    : sql<number | null>`null::int`;
  return db
    .selectFrom('open_requests as r')
    .innerJoin('users as u', 'u.id', 'r.client_id')
    .leftJoin('open_request_advocates as s', (j) =>
      j.onRef('s.request_id', '=', 'r.id').on('s.advocate_id', '=', me),
    )
    .select([
      'r.id',
      'r.client_id',
      'r.matter_type',
      'r.description',
      'r.area_text',
      'r.urgency',
      'r.preferred_mode',
      'r.status',
      'r.accept_count',
      'r.max_accepts',
      'r.cost_credits',
      'r.created_at',
      'r.expires_at',
      's.state as my_state',
    ])
    .select([km.as('km'), sql<string>`r.created_at::text`.as('created_text')])
    .where(notBlockedSql(me, 'r.client_id'))
    .where(clientActive);
}
export type CardRow = Awaited<
  ReturnType<ReturnType<typeof forAdvocate>['executeTakeFirstOrThrow']>
>;

/** Already talking to this client: a live consultation request between the two. */
export const inContact = (me: string) => sql<boolean>`exists (
  select 1 from consultation_requests c
   where c.client_id = r.client_id and c.advocate_id = ${me}::uuid
     and c.status in ('pending', 'proposed', 'accepted'))`;

/** Open now, not dismissed or accepted by me, and I am not already talking to this client. */
export const openFor = (me: string) => sql<boolean>`(
  r.status = 'open' and r.expires_at > now()
  and coalesce(s.state, 'new') not in ('dismissed', 'accepted')
  and not ${inContact(me)})`;

export const within = (at: LatLng, km: number) =>
  sql<boolean>`ST_DWithin(r.location, ${pointSql(at)}, ${km * 1000}::float8)`;

/** The ones I accepted, also after they ended, with the client and what the accept created. */
export function unlocked(db: Executor, me: string, at: LatLng | null) {
  return forAdvocate(db, me, at)
    .leftJoin('consultation_requests as c', 'c.id', 's.consultation_id')
    .leftJoin('leads as l', (j) =>
      j.onRef('l.consultation_request_id', '=', 'c.id').on('l.deleted_at', 'is', null),
    )
    .select([
      'u.full_name as client_name',
      'u.avatar_file_id as client_avatar',
      'c.chat_thread_id',
      'c.id as consultation_id',
      'l.id as lead_id',
      's.credits_paid',
      's.accepted_at',
      's.refunded_at',
      sql<string>`s.accepted_at::text`.as('accepted_text'),
    ])
    .where('s.state', '=', 'accepted');
}
export type UnlockedRow = Awaited<
  ReturnType<ReturnType<typeof unlocked>['executeTakeFirstOrThrow']>
>;

/** false when the state is final (accepted, dismissed). */
export async function setState(
  db: Executor,
  requestId: string,
  advocateId: string,
  state: 'seen' | 'hidden' | 'dismissed',
): Promise<boolean> {
  const row = await db
    .insertInto('open_request_advocates')
    .values({ request_id: requestId, advocate_id: advocateId, state })
    .onConflict((oc) =>
      oc
        .columns(['request_id', 'advocate_id'])
        .doUpdateSet({ state, updated_at: new Date() })
        .where('open_request_advocates.state', 'not in', ['accepted', 'dismissed']),
    )
    .returning('state')
    .executeTakeFirst();
  return row !== undefined;
}

/** The first look; never changes a state that is already there. */
export async function markSeen(db: Executor, requestId: string, advocateId: string) {
  await db
    .insertInto('open_request_advocates')
    .values({ request_id: requestId, advocate_id: advocateId, state: 'seen' })
    .onConflict((oc) => oc.columns(['request_id', 'advocate_id']).doNothing())
    .execute();
}
