import { sql } from 'kysely';
import type { Executor } from '../auth/auth.repo.js';
import type { ThreadKind } from './chat.schemas.js';

/** A thread as one member sees it: their membership, the other person, last message, unread. */
export interface ThreadRow {
  id: string;
  kind: ThreadKind;
  created_by: string | null;
  sos_incident_id: string | null;
  sos_code: string | null;
  sos_live: boolean;
  consultation_id: string | null;
  last_read_message_id: string | null;
  muted_until: Date | string | null;
  left_at: Date | string | null;
  last_message_at: Date | string | null;
  sort_at: string;
  me_suspended: boolean;
  other_id: string | null;
  other_name: string | null;
  other_role: 'client' | 'advocate' | null;
  other_avatar_file_id: string | null;
  other_gone: boolean;
  blocked: boolean;
  blocked_by_me: boolean;
  lm_id: string | null;
  lm_kind: string | null;
  lm_body: string | null;
  lm_body_encrypted: boolean | null;
  lm_sender_id: string | null;
  lm_deleted_at: Date | string | null;
  lm_mime: string | null;
  lm_created_at: Date | string | null;
  unread: number;
  /** Groups (16c). */
  g_title: string | null;
  g_description: string | null;
  g_photo_file_id: string | null;
  my_role: 'owner' | 'admin' | 'member';
  member_count: number;
}

/**
 * My threads. Without `id`: current ones only, active SOSs first, then the latest message. With
 * `id`: that one, also when I have left it (a withdrawn SOS responder reads up to then).
 */
export async function findThreads(
  db: Executor,
  me: string,
  f: {
    id?: string;
    kind?: string;
    after?: { pinned: boolean; sortAt: string; id: string };
    limit: number;
  },
): Promise<ThreadRow[]> {
  const which = f.id ? sql`and t.id = ${f.id}::uuid` : sql`and m.left_at is null`;
  const ofKind = f.kind ? sql`and t.kind = ${f.kind}` : sql``;
  // A chat someone started but never wrote in is shown to the starter only.
  const started = f.id
    ? sql``
    : sql`and (mine.kind <> 'direct' or mine.created_by = ${me}::uuid or lm.id is not null)`;
  const page = f.after
    ? sql`and (mine.sos_live, mine.sort_ts, mine.id)
              < (${f.after.pinned}::boolean, ${f.after.sortAt}::timestamptz, ${f.after.id}::uuid)`
    : sql``;
  const res = await sql<ThreadRow>`
    with mine as (
      select t.id, t.kind, t.created_by, t.sos_incident_id, t.last_message_at,
             coalesce(t.last_message_at, t.created_at) as sort_ts,
             m.last_read_message_id, m.muted_until, m.left_at, m.role as my_role,
             t.title as g_title, t.description as g_description, t.photo_file_id as g_photo_file_id,
             i.code as sos_code,
             coalesce(i.status in ('active', 'responding'), false) as sos_live
        from chat_members m
        join chat_threads t on t.id = m.thread_id
        left join sos_incidents i on i.id = t.sos_incident_id
       where m.user_id = ${me}::uuid ${which} ${ofKind}
    )
    select mine.id, mine.kind, mine.created_by, mine.sos_incident_id, mine.sos_code, mine.sos_live,
           mine.my_role, mine.g_title, mine.g_description, mine.g_photo_file_id,
           (case when mine.kind = 'group' then (select count(*)::int from chat_members gm
              where gm.thread_id = mine.id and gm.left_at is null) else 0 end) as member_count,
           cr.id as consultation_id,
           mine.last_read_message_id, mine.muted_until, mine.left_at, mine.last_message_at,
           mine.sort_ts::text as sort_at,
           coalesce(mp.status = 'suspended', false) as me_suspended,
           o.id as other_id, o.name as other_name, o.role as other_role,
           o.avatar_file_id as other_avatar_file_id, coalesce(o.gone, true) as other_gone,
           (b_me.blocker_id is not null or b_other.blocker_id is not null) as blocked,
           b_me.blocker_id is not null as blocked_by_me,
           lm.id as lm_id, lm.kind as lm_kind, lm.body as lm_body,
           lm.body_encrypted as lm_body_encrypted, lm.sender_id as lm_sender_id,
           lm.deleted_at as lm_deleted_at, lm.mime as lm_mime, lm.created_at as lm_created_at,
           (select count(*)::int from (
              select 1 from messages x
               where x.thread_id = mine.id and x.deleted_at is null
                 and x.sender_id <> ${me}::uuid
                 -- newer than the read marker by (created_at, id): ids alone tie within a millisecond
                 and (mine.last_read_message_id is null or coalesce(
                       (x.created_at, x.id) > (select r.created_at, r.id from messages r
                                                where r.id = mine.last_read_message_id),
                       x.id > mine.last_read_message_id))
                 and (mine.left_at is null or x.created_at <= mine.left_at)
               limit 100) n) as unread
      from mine
      left join advocate_profiles mp on mp.user_id = ${me}::uuid
      left join lateral (
        select u.id, coalesce(u.full_name, p.roll_name) as name, u.role, u.avatar_file_id,
               -- nobody can write to a deleted, being deleted or suspended account
               (u.status <> 'active' or u.deleted_at is not null
                 or u.deletion_requested_at is not null
                 or coalesce(p.status, '') = 'suspended') as gone
          from chat_members om
          join users u on u.id = om.user_id
          left join advocate_profiles p on p.user_id = u.id
         where mine.kind in ('direct', 'consultation')
           and om.thread_id = mine.id and om.user_id <> ${me}::uuid
         limit 1) o on true
      left join blocks b_me on b_me.blocker_id = ${me}::uuid and b_me.blocked_id = o.id
      left join blocks b_other on b_other.blocker_id = o.id and b_other.blocked_id = ${me}::uuid
      left join lateral (
        select c.id from consultation_requests c
         where mine.kind = 'consultation' and c.chat_thread_id = mine.id
         order by c.created_at desc, c.id desc limit 1) cr on true
      left join lateral (
        select x.id, x.kind, x.body, x.body_encrypted, x.sender_id, x.deleted_at, x.created_at,
               fl.mime
          from messages x left join files fl on fl.id = x.file_id
         where x.thread_id = mine.id
           and (mine.left_at is null or x.created_at <= mine.left_at)
         order by x.id desc limit 1) lm on true
     where true ${started} ${page}
     order by mine.sos_live desc, mine.sort_ts desc, mine.id desc
     limit ${f.limit}`.execute(db);
  return res.rows;
}

export interface MemberRow {
  id: string;
  name: string | null;
  role: 'client' | 'advocate';
  avatar_file_id: string | null;
  last_read_message_id: string | null;
  muted_until: Date | string | null;
  left_at: Date | string | null;
  group_role: 'owner' | 'admin' | 'member';
}

export async function listMembers(db: Executor, threadId: string): Promise<MemberRow[]> {
  return (await db
    .selectFrom('chat_members as m')
    .innerJoin('users as u', 'u.id', 'm.user_id')
    .leftJoin('advocate_profiles as p', 'p.user_id', 'u.id')
    .select((eb) => [
      'u.id',
      eb.fn.coalesce('u.full_name', 'p.roll_name').as('name'),
      'u.role',
      'u.avatar_file_id',
      'm.last_read_message_id',
      'm.muted_until',
      'm.left_at',
      'm.role as group_role',
    ])
    .where('m.thread_id', '=', threadId)
    .orderBy('m.joined_at')
    .orderBy('u.id')
    .execute()) as MemberRow[];
}

const messageQuery = (db: Executor) =>
  db
    .selectFrom('messages as m')
    .leftJoin('files as f', 'f.id', 'm.file_id')
    .selectAll('m')
    .select(['f.mime as file_mime', 'f.size_bytes as file_size']);
export type MessageRow = NonNullable<
  Awaited<ReturnType<ReturnType<typeof messageQuery>['executeTakeFirst']>>
>;

export async function findMessage(db: Executor, threadId: string, id: string) {
  return messageQuery(db)
    .where('m.thread_id', '=', threadId)
    .where('m.id', '=', id)
    .executeTakeFirst();
}

export async function listMessages(
  db: Executor,
  threadId: string,
  f: { before?: string; after?: string; until: Date | string | null; limit: number },
): Promise<MessageRow[]> {
  return messageQuery(db)
    .where('m.thread_id', '=', threadId)
    .$if(f.before !== undefined, (q) => q.where('m.id', '<', f.before!))
    .$if(f.after !== undefined, (q) => q.where('m.id', '>', f.after!))
    .$if(f.until !== null, (q) => q.where('m.created_at', '<=', new Date(f.until!)))
    .orderBy('m.id', f.after !== undefined ? 'asc' : 'desc')
    .limit(f.limit)
    .execute();
}

export async function findByClientMsgId(
  db: Executor,
  threadId: string,
  senderId: string,
  clientMsgId: string,
) {
  return messageQuery(db)
    .where('m.thread_id', '=', threadId)
    .where('m.sender_id', '=', senderId)
    .where('m.client_msg_id', '=', clientMsgId)
    .executeTakeFirst();
}

/**
 * May this user open this file: it is in a message they can see (not deleted, and not sent after
 * they left). Blocks don't matter: the history stays readable.
 */
export async function canReadMessageFile(db: Executor, userId: string, fileId: string) {
  const row = await db
    .selectFrom('messages as m')
    .innerJoin('chat_members as cm', 'cm.thread_id', 'm.thread_id')
    .select('m.id')
    .where('m.file_id', '=', fileId)
    .where('m.deleted_at', 'is', null)
    .where('cm.user_id', '=', userId)
    .where((eb) =>
      eb.or([eb('cm.left_at', 'is', null), eb('m.created_at', '<=', eb.ref('cm.left_at'))]),
    )
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/** Serialises sends in a thread (message order, the reply limit). */
export async function lockThread(db: Executor, threadId: string): Promise<void> {
  await db.selectFrom('chat_threads').select('id').where('id', '=', threadId).forUpdate().execute();
}

/** Direct chats: how many messages I sent, and whether the other person ever wrote. */
export async function replyState(db: Executor, threadId: string, me: string) {
  const row = await db
    .selectFrom('messages')
    .select((eb) => [
      eb.fn.countAll<string>().filterWhere('sender_id', '=', me).as('mine'),
      eb.fn.countAll<string>().filterWhere('sender_id', '!=', me).as('theirs'),
    ])
    .where('thread_id', '=', threadId)
    .where('kind', '!=', 'system')
    .executeTakeFirstOrThrow();
  return { mine: Number(row.mine), replied: Number(row.theirs) > 0 };
}

/** Moves my read pointer forward only. Returns whether it moved. */
export async function moveReadPointer(
  db: Executor,
  threadId: string,
  userId: string,
  messageId: string,
): Promise<boolean> {
  const res = await db
    .updateTable('chat_members')
    .set({ last_read_message_id: messageId })
    .where('thread_id', '=', threadId)
    .where('user_id', '=', userId)
    .where((eb) =>
      eb.or([eb('last_read_message_id', 'is', null), eb('last_read_message_id', '<', messageId)]),
    )
    .executeTakeFirst();
  return Number(res.numUpdatedRows) > 0;
}

/** Module 16c: current members of a group can open its photo. */
export async function canReadGroupPhoto(db: Executor, userId: string, fileId: string) {
  const row = await db
    .selectFrom('chat_threads as t')
    .innerJoin('chat_members as m', 'm.thread_id', 't.id')
    .select('t.id')
    .where('t.photo_file_id', '=', fileId)
    .where('m.user_id', '=', userId)
    .where('m.left_at', 'is', null)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}
