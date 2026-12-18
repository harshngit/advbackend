import { sql } from 'kysely';
import { FEED } from '../../config/feed.js';
import { db } from '../../db/kysely.js';
import { isBlockedEitherWay, notBlockedSql } from '../../lib/blocks.js';
import { decodeCursor, encodeCursor, isUuidValue, type CursorValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { enforce } from '../../lib/rateLimit.js';
import { publish } from '../../realtime/publish.js';
import type { Executor } from '../auth/auth.repo.js';
import { personCards, unknownPerson } from '../feed/feed.people.js';
import { addDigestItem, toPeople } from '../feed/feed.service.js';
import { notify } from '../notifications/notify.js';
import type {
  ConnectionItem,
  ListConnectionsQuery,
  PageQuery,
  SuggestionItem,
} from './network.schemas.js';

/**
 * Module 18c: follow (one-way, no approval) and connect (request → accept / decline; accepting
 * makes both follow each other). Routes check FEED_MODE, advocates, verification. The other person
 * must be a verified advocate I can see (not blocked either way, same world); otherwise 404.
 */
const DAY = 24 * 3600;
const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());
const isTime = (v: CursorValue) => typeof v === 'string' && !Number.isNaN(Date.parse(v));
const cursorOf = (c: string | undefined) =>
  c ? decodeCursor(c, [isTime, isUuidValue]) : undefined;
const personNotFound = () => AppError.notFound('Advocate not found.');
const connectionNotFound = () => AppError.notFound('Connection not found.');

/** A verified advocate other than me that I can see. */
async function assertReachable(ex: Executor, me: string, other: string, self: string) {
  if (other === me) throw AppError.businessRule(self, "You can't do that with yourself.");
  const row = await ex
    .selectFrom('users as u')
    .innerJoin('advocate_profiles as p', 'p.user_id', 'u.id')
    .select('u.id')
    .where('u.id', '=', other)
    .where('u.deleted_at', 'is', null)
    .where('p.status', '=', 'verified')
    .executeTakeFirst();
  if (!row || (await isBlockedEitherWay(ex, me, other))) throw personNotFound();
}

/** An advocate whose profile I can open (any status), for the followers / following lists. */
async function assertVisible(me: string, other: string) {
  const row = await db
    .selectFrom('users')
    .select(['id', 'role'])
    .where('id', '=', other)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (!row || row.role !== 'advocate' || (await isBlockedEitherWay(db, me, other))) {
    throw personNotFound();
  }
}

// --- follows -----------------------------------------------------------------------------------

/** POST /v1/users/:id/follow (idempotent). */
export async function follow(me: string, other: string): Promise<void> {
  await assertReachable(db, me, other, 'CANNOT_FOLLOW_SELF');
  const exists = await db
    .selectFrom('follows')
    .select('follower_id')
    .where('follower_id', '=', me)
    .where('followee_id', '=', other)
    .executeTakeFirst();
  if (exists) return;
  await enforce(
    `net-follow:${me}`,
    FEED.followsPerDay,
    DAY,
    'Too many follows today. Please try again tomorrow.',
  );
  await db.transaction().execute(async (trx) => {
    const added = await trx
      .insertInto('follows')
      .values({ follower_id: me, followee_id: other })
      .onConflict((oc) => oc.columns(['follower_id', 'followee_id']).doNothing())
      .returning('follower_id')
      .executeTakeFirst();
    if (added) {
      await addDigestItem(trx, { userId: other, type: 'network.follow', actorId: me });
    }
  });
}

/** DELETE /v1/users/:id/follow (idempotent). */
export async function unfollow(me: string, other: string): Promise<void> {
  await db
    .deleteFrom('follows')
    .where('follower_id', '=', me)
    .where('followee_id', '=', other)
    .execute();
  await db
    .deleteFrom('network_digest_items')
    .where('user_id', '=', other)
    .where('actor_id', '=', me)
    .where('type', '=', 'network.follow')
    .where('sent_at', 'is', null)
    .execute();
}

/** GET /v1/users/:id/followers | following: newest first, blocked people left out. */
export async function listFollows(
  me: string,
  userId: string,
  which: 'followers' | 'following',
  q: PageQuery,
) {
  await assertVisible(me, userId);
  const c = cursorOf(q.cursor);
  const [mine, theirs] =
    which === 'followers'
      ? (['followee_id', 'follower_id'] as const)
      : (['follower_id', 'followee_id'] as const);
  const rows = await db
    .selectFrom('follows as f')
    .select([`f.${theirs} as id`, 'f.created_at'])
    .select(sql<string>`f.created_at::text`.as('created_text'))
    .where(`f.${mine}`, '=', userId)
    .where(notBlockedSql(me, `f.${theirs}`))
    .$if(c !== undefined, (qb) =>
      qb.where(
        sql<boolean>`(f.created_at, ${sql.ref(`f.${theirs}`)}) < (${c![0]}::timestamptz, ${c![1]}::uuid)`,
      ),
    )
    .orderBy('f.created_at', 'desc')
    .orderBy(`f.${theirs}`, 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: await toPeople(page),
    nextCursor: rows.length > q.limit && last ? encodeCursor([last.created_text, last.id]) : null,
  };
}

// --- connections --------------------------------------------------------------------------------

type ConnRow = {
  id: string;
  requester_id: string;
  addressee_id: string;
  status: string;
  created_at: Date;
  responded_at: Date | null;
};

async function toConnections(me: string, rows: ConnRow[]): Promise<ConnectionItem[]> {
  const others = rows.map((r) => (r.requester_id === me ? r.addressee_id : r.requester_id));
  const people = await personCards(others);
  return rows.map((r, i) => ({
    id: r.id,
    status: r.status as 'pending' | 'accepted',
    direction: r.requester_id === me ? 'outgoing' : 'incoming',
    person: people.get(others[i]!) ?? unknownPerson(others[i]!),
    createdAt: iso(r.created_at)!,
    respondedAt: iso(r.responded_at),
  }));
}

const CONN_COLUMNS = [
  'c.id',
  'c.requester_id',
  'c.addressee_id',
  'c.status',
  'c.created_at',
  'c.responded_at',
] as const;

/** GET /v1/connections?status=accepted|incoming|outgoing */
export async function listConnections(me: string, q: ListConnectionsQuery) {
  const c = cursorOf(q.cursor);
  const orderCol = q.status === 'accepted' ? 'c.responded_at' : 'c.created_at';
  const rows = await db
    .selectFrom('connections as c')
    .select(CONN_COLUMNS)
    .select(sql<string>`${sql.ref(orderCol)}::text`.as('order_text'))
    .$call((qb) => {
      if (q.status === 'accepted') {
        return qb
          .where('c.status', '=', 'accepted')
          .where((eb) => eb.or([eb('c.requester_id', '=', me), eb('c.addressee_id', '=', me)]))
          .where(
            sql<boolean>`(${notBlockedSql(me, 'c.requester_id')} and ${notBlockedSql(me, 'c.addressee_id')})`,
          );
      }
      const [mine, theirs] =
        q.status === 'incoming'
          ? (['c.addressee_id', 'c.requester_id'] as const)
          : (['c.requester_id', 'c.addressee_id'] as const);
      return qb
        .where('c.status', '=', 'pending')
        .where(mine, '=', me)
        .where(notBlockedSql(me, theirs));
    })
    .$if(c !== undefined, (qb) =>
      qb.where(
        sql<boolean>`(${sql.ref(orderCol)}, c.id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`,
      ),
    )
    .orderBy(orderCol, 'desc')
    .orderBy('c.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: await toConnections(me, page),
    nextCursor: rows.length > q.limit && last ? encodeCursor([last.order_text, last.id]) : null,
  };
}

const pairOf = (a: string, b: string) =>
  db
    .selectFrom('connections as c')
    .select(CONN_COLUMNS)
    .where(
      sql<boolean>`least(c.requester_id, c.addressee_id) = least(${a}::uuid, ${b}::uuid)
        and greatest(c.requester_id, c.addressee_id) = greatest(${a}::uuid, ${b}::uuid)`,
    );

const tell = (id: string, status: string, people: string[]) => {
  for (const u of people) publish(`user:${u}`, 'connection:updated', { id, status });
};

/** POST /v1/connections { userId } → pending. */
export async function requestConnection(me: string, other: string): Promise<ConnectionItem> {
  await assertReachable(db, me, other, 'CANNOT_CONNECT_SELF');
  const existing = await pairOf(me, other).executeTakeFirst();
  if (existing?.status === 'accepted') {
    throw AppError.conflict('ALREADY_CONNECTED', 'You are already connected.', {
      connectionId: existing.id,
    });
  }
  if (existing?.status === 'pending') {
    throw AppError.conflict(
      'REQUEST_PENDING',
      existing.requester_id === me
        ? 'Your request is waiting for an answer.'
        : 'They already asked to connect with you. Accept their request instead.',
      {
        connectionId: existing.id,
        direction: existing.requester_id === me ? 'outgoing' : 'incoming',
      },
    );
  }
  if (existing?.status === 'declined') {
    const until =
      new Date(existing.responded_at ?? existing.created_at).getTime() +
      FEED.declinedResendDays * DAY * 1000;
    if (existing.requester_id === me && until > Date.now()) {
      throw AppError.businessRule(
        'RECENTLY_DECLINED',
        `You can ask again after ${FEED.declinedResendDays} days.`,
        { retryAt: new Date(until).toISOString() },
      );
    }
  }
  const pending = await db
    .selectFrom('connections')
    .select(sql<string>`count(*)`.as('n'))
    .where('requester_id', '=', me)
    .where('status', '=', 'pending')
    .executeTakeFirstOrThrow();
  if (Number(pending.n) >= FEED.maxPendingOutgoing) {
    throw AppError.businessRule(
      'TOO_MANY_PENDING_REQUESTS',
      `You have ${FEED.maxPendingOutgoing} requests waiting. Withdraw some first.`,
    );
  }
  await enforce(
    `net-connect:${me}`,
    FEED.connectRequestsPerDay,
    DAY,
    'Too many connection requests today. Please try again tomorrow.',
  );
  const id = await db.transaction().execute(async (trx) => {
    if (existing) await trx.deleteFrom('connections').where('id', '=', existing.id).execute();
    const row = await trx
      .insertInto('connections')
      .values({ requester_id: me, addressee_id: other })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  await notify('network.connection_request', {
    recipients: [other],
    data: { connectionId: id },
    dedupeKey: `network.connection_request:${id}`,
  });
  tell(id, 'pending', [me, other]);
  return getConnection(me, id);
}

async function getConnection(me: string, id: string): Promise<ConnectionItem> {
  const row = await db
    .selectFrom('connections as c')
    .select(CONN_COLUMNS)
    .where('c.id', '=', id)
    .executeTakeFirstOrThrow();
  return (await toConnections(me, [row]))[0]!;
}

/** Mine and live (pending / accepted), locked; the other side must still be visible. */
async function lockMine(trx: Executor, me: string, id: string) {
  const row = await trx
    .selectFrom('connections as c')
    .select(CONN_COLUMNS)
    .where('c.id', '=', id)
    .where((eb) => eb.or([eb('c.requester_id', '=', me), eb('c.addressee_id', '=', me)]))
    .where('c.status', 'in', ['pending', 'accepted'])
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw connectionNotFound();
  const other = row.requester_id === me ? row.addressee_id : row.requester_id;
  if (await isBlockedEitherWay(trx, me, other)) throw connectionNotFound();
  return { row, other };
}

const bumpStats = (trx: Executor, ids: string[], by: 1 | -1) =>
  trx
    .updateTable('advocate_profiles')
    .set({ stats_connections: sql`greatest(stats_connections + ${by}, 0)` })
    .where('user_id', 'in', ids)
    .execute();

/** POST /v1/connections/:id/accept (addressee): connected + both follow each other. */
export async function acceptConnection(me: string, id: string): Promise<ConnectionItem> {
  const out = await db.transaction().execute(async (trx) => {
    const { row, other } = await lockMine(trx, me, id);
    if (row.status === 'accepted') return null;
    if (row.addressee_id !== me) throw connectionNotFound();
    await trx
      .updateTable('connections')
      .set({ status: 'accepted', responded_at: new Date(), updated_at: new Date() })
      .where('id', '=', id)
      .execute();
    await trx
      .insertInto('follows')
      .values([
        { follower_id: me, followee_id: other },
        { follower_id: other, followee_id: me },
      ])
      .onConflict((oc) => oc.columns(['follower_id', 'followee_id']).doNothing())
      .execute();
    await bumpStats(trx, [me, other], 1);
    return other;
  });
  if (out) {
    await notify('network.connection_accepted', {
      recipients: [out],
      data: { connectionId: id },
      dedupeKey: `network.connection_accepted:${id}`,
    });
    tell(id, 'accepted', [me, out]);
  }
  return getConnection(me, id);
}

/** POST /v1/connections/:id/decline (addressee, pending). No push. */
export async function declineConnection(
  me: string,
  id: string,
): Promise<{ id: string; status: 'declined' }> {
  const other = await db.transaction().execute(async (trx) => {
    const { row, other } = await lockMine(trx, me, id);
    if (row.addressee_id !== me || row.status !== 'pending') throw connectionNotFound();
    await trx
      .updateTable('connections')
      .set({ status: 'declined', responded_at: new Date(), updated_at: new Date() })
      .where('id', '=', id)
      .execute();
    return other;
  });
  tell(id, 'declined', [me, other]);
  return { id, status: 'declined' };
}

/** DELETE /v1/connections/:id: withdraw / ignore a request, or remove a connection (no unfollow). */
export async function removeConnection(me: string, id: string): Promise<void> {
  const other = await db.transaction().execute(async (trx) => {
    const { row, other } = await lockMine(trx, me, id);
    await trx.deleteFrom('connections').where('id', '=', id).execute();
    if (row.status === 'accepted') await bumpStats(trx, [me, other], -1);
    return other;
  });
  tell(id, 'removed', [me, other]);
}

/** Accepted connections (profile stats.connections). */
export async function countConnections(ex: Executor, userId: string): Promise<number> {
  const row = await ex
    .selectFrom('connections')
    .select(sql<string>`count(*)`.as('n'))
    .where('status', '=', 'accepted')
    .where((eb) => eb.or([eb('requester_id', '=', userId), eb('addressee_id', '=', userId)]))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

/**
 * GET /v1/connections/suggestions: verified advocates with my primary court or in its district,
 * not me, not connected or requested either way, not blocked / other world; most mutual
 * connections first, then name. Max 20.
 */
export async function suggestions(me: string): Promise<{ items: SuggestionItem[] }> {
  const { rows } = await sql<{ id: string; mutual: number }>`
    with mine as (
      select c.id as court_id, c.district, c.state
      from advocate_profiles ap join courts c on c.id = ap.primary_court_id
      where ap.user_id = ${me}::uuid
    ),
    my_conn as (
      select case when requester_id = ${me}::uuid then addressee_id else requester_id end as id
      from connections
      where status = 'accepted' and ${me}::uuid in (requester_id, addressee_id)
    )
    select u.id,
      (select count(*)::int from connections x
        where x.status = 'accepted'
          and (case when x.requester_id = u.id then x.addressee_id else x.requester_id end) in (select id from my_conn)
          and u.id in (x.requester_id, x.addressee_id)) as mutual
    from users u
    join advocate_profiles p on p.user_id = u.id and p.status = 'verified'
    join courts pc on pc.id = p.primary_court_id
    join mine on (pc.id = mine.court_id or (pc.district = mine.district and pc.state = mine.state))
    where u.id <> ${me}::uuid and u.deleted_at is null and u.role = 'advocate'
      and ${notBlockedSql(me, 'u.id')}
      and not exists (
        select 1 from connections k
        where least(k.requester_id, k.addressee_id) = least(u.id, ${me}::uuid)
          and greatest(k.requester_id, k.addressee_id) = greatest(u.id, ${me}::uuid)
          and k.status in ('pending', 'accepted'))
    order by mutual desc, u.full_name asc nulls last, u.id
    limit ${FEED.suggestionsMax}`.execute(db);
  const people = await personCards(rows.map((r) => r.id));
  return {
    items: rows.map((r) => ({
      ...(people.get(r.id) ?? unknownPerson(r.id)),
      mutualConnections: r.mutual,
    })),
  };
}
