import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { isBlockedEitherWay } from '../../lib/blocks.js';
import { AppError } from '../../lib/errors.js';
import { publish, realtimeServer } from '../../realtime/publish.js';
import { logger } from '../../lib/logger.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import { findLiveFile } from '../files/files.repo.js';
import { assertOwnFile, releaseFile } from '../files/files.service.js';
import { CHAT } from './chat.config.js';
import * as repo from './chat.repo.js';
import type { CreateGroupBody, UpdateGroupBody } from './chat.schemas.js';
import { getThread, type Caller } from './chat.service.js';
import { deleteEmptyThreads, systemMessage } from './chat.threads.js';

/**
 * Module 16c: advocate group chats (plans/16-chat.md, decided 18 Dec).
 *  - Verified advocates create groups and can be added; joining = being added (no links, no search).
 *  - owner / admin / member. Owner + admins: add, remove members, edit name / photo / description.
 *    Owner only: make or remove admins, delete the group.
 *  - Leaving or being removed deletes the membership row: no access at all any more (404), no
 *    pushes, no socket events. The owner leaving passes ownership to the oldest admin, else the oldest
 *    member; the last one leaving deletes the group.
 *  - Messages use the normal chat code (sendMessage, edit, delete, report).
 */
type GroupRole = 'owner' | 'admin' | 'member';
const DAY = 24 * 3600_000;
const notFound = () => AppError.notFound('Chat not found.');
const roleNeeded = (what: string) =>
  AppError.forbidden(`Only ${what} can do this.`, 'GROUP_ROLE_REQUIRED');

const verifiedOnly = (caller: Caller) => {
  if (!caller.verified) {
    throw AppError.forbidden(
      'You can use group chats once your enrolment is verified.',
      'ADVOCATE_NOT_VERIFIED',
    );
  }
};

/** My role in this group (I am a current member), else 404. Also 404 for a chat that isn't a group. */
async function myRole(executor: Executor, me: string, id: string): Promise<GroupRole> {
  const row = await executor
    .selectFrom('chat_members as m')
    .innerJoin('chat_threads as t', 't.id', 'm.thread_id')
    .select('m.role')
    .where('m.thread_id', '=', id)
    .where('m.user_id', '=', me)
    .where('m.left_at', 'is', null)
    .where('t.kind', '=', 'group')
    .executeTakeFirst();
  if (!row) throw notFound();
  return row.role as GroupRole;
}

/** The role of a member of a group, or null. */
export async function groupRoleOf(
  executor: Executor,
  userId: string,
  id: string,
): Promise<GroupRole | null> {
  const row = await executor
    .selectFrom('chat_members as m')
    .innerJoin('chat_threads as t', 't.id', 'm.thread_id')
    .select('m.role')
    .where('m.thread_id', '=', id)
    .where('m.user_id', '=', userId)
    .where('m.left_at', 'is', null)
    .where('t.kind', '=', 'group')
    .executeTakeFirst();
  return (row?.role as GroupRole | undefined) ?? null;
}

const lockGroup = (trx: Executor, id: string) => repo.lockThread(trx, id);

async function nameOf(executor: Executor, id: string): Promise<string> {
  const row = await executor
    .selectFrom('users as u')
    .leftJoin('advocate_profiles as p', 'p.user_id', 'u.id')
    .select((eb) => eb.fn.coalesce('u.full_name', 'p.roll_name').as('name'))
    .where('u.id', '=', id)
    .executeTakeFirst();
  return row?.name ?? 'An advocate';
}

/**
 * The people who can be added: verified, active advocates, not being deleted, not blocked either
 * way with the one adding. Anyone else → one neutral 422 that never says why.
 */
async function assertAddable(trx: Executor, me: string, ids: string[]): Promise<void> {
  const rows = await trx
    .selectFrom('users as u')
    .innerJoin('advocate_profiles as p', 'p.user_id', 'u.id')
    .select('u.id')
    .where('u.id', 'in', ids)
    .where('u.role', '=', 'advocate')
    .where('u.status', '=', 'active')
    .where('u.deleted_at', 'is', null)
    .where('u.deletion_requested_at', 'is', null)
    .where('p.status', '=', 'verified')
    .execute();
  const ok = new Set(rows.map((r) => r.id));
  const bad: string[] = [];
  for (const id of ids) {
    if (id === me || !ok.has(id) || (await isBlockedEitherWay(trx, me, id))) bad.push(id);
  }
  if (bad.length > 0) {
    throw AppError.businessRule(
      'MEMBERS_NOT_AVAILABLE',
      bad.length === 1
        ? "This person can't be added to the group."
        : "Some of these people can't be added to the group.",
      { userIds: bad },
    );
  }
}

async function memberCount(trx: Executor, id: string): Promise<number> {
  const row = await trx
    .selectFrom('chat_members')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('thread_id', '=', id)
    .where('left_at', 'is', null)
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

function assertRoom(count: number, adding: number) {
  if (count + adding > CHAT.groupMaxMembers) {
    throw AppError.businessRule(
      'GROUP_FULL',
      `A group can have at most ${CHAT.groupMaxMembers} members.`,
      { limit: CHAT.groupMaxMembers, members: count },
    );
  }
}

async function photoOf(me: string, fileId: string): Promise<string> {
  const file = await assertOwnFile(me, fileId, 'chat_group_photo', 'photoFileId');
  return file.id;
}

/** After commit: every current member refreshes the group; the people who left drop it. */
async function announce(id: string, gone: string[] = []): Promise<void> {
  const members = await db
    .selectFrom('chat_members')
    .select('user_id')
    .where('thread_id', '=', id)
    .where('left_at', 'is', null)
    .execute();
  for (const m of members)
    publish(`user:${m.user_id}`, 'chat:group', { threadId: id, removed: false });
  for (const u of gone) publish(`user:${u}`, 'chat:group', { threadId: id, removed: true });
}

/** Their sockets leave the room at once (typing / read events), on every process. */
function leaveRoom(userId: string, id: string) {
  try {
    realtimeServer()?.in(`user:${userId}`).socketsLeave(`chat:${id}`);
  } catch (err) {
    logger.debug({ err }, 'chat: leaving the room failed');
  }
}

/** POST /v1/chats/groups */
export async function createGroup(caller: Caller, b: CreateGroupBody) {
  verifiedOnly(caller);
  const me = caller.userId;
  const ids = [...new Set(b.memberIds)];
  const photo = b.photoFileId ? await photoOf(me, b.photoFileId) : null;
  const id = await db.transaction().execute(async (trx) => {
    const key = `chat:group:${me}`;
    await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx);
    const recent = await trx
      .selectFrom('chat_threads')
      .select('created_at')
      .where('kind', '=', 'group')
      .where('created_by', '=', me)
      .where('created_at', '>', new Date(Date.now() - DAY))
      .orderBy('created_at')
      .execute();
    if (recent.length >= CHAT.groupsPerDay) {
      const frees = new Date(recent[0]!.created_at).getTime() + DAY;
      throw new AppError(
        429,
        'GROUP_LIMIT_REACHED',
        `You can create at most ${CHAT.groupsPerDay} groups a day. Please try again later.`,
        {
          details: { limit: CHAT.groupsPerDay, retryAt: new Date(frees).toISOString() },
          retryAfterSec: Math.max(1, Math.ceil((frees - Date.now()) / 1000)),
        },
      );
    }
    await assertAddable(trx, me, ids);
    assertRoom(1, ids.length);
    if (photo) await findLiveFile(trx, photo, { forUpdate: true });
    const t = await trx
      .insertInto('chat_threads')
      .values({
        kind: 'group',
        title: b.title,
        description: b.description ?? null,
        photo_file_id: photo,
        created_by: me,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('chat_members')
      .values([
        { thread_id: t.id, user_id: me, role: 'owner' },
        ...ids.map((u) => ({ thread_id: t.id, user_id: u, role: 'member' })),
      ])
      .execute();
    await systemMessage(trx, t.id, `${await nameOf(trx, me)} created the group`);
    return t.id;
  });
  await announce(id);
  return getThread(me, id);
}

/** PATCH /v1/chats/:id/group: owner or admin. */
export async function updateGroup(caller: Caller, id: string, b: UpdateGroupBody) {
  const me = caller.userId;
  const photo = b.photoFileId ? await photoOf(me, b.photoFileId) : b.photoFileId;
  await db.transaction().execute(async (trx) => {
    await lockGroup(trx, id);
    const role = await myRole(trx, me, id);
    if (role === 'member') throw roleNeeded('the owner or an admin');
    const t = await trx
      .selectFrom('chat_threads')
      .select(['title', 'photo_file_id'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    await trx
      .updateTable('chat_threads')
      .set({
        ...(b.title !== undefined && { title: b.title }),
        ...(b.description !== undefined && { description: b.description }),
        ...(photo !== undefined && { photo_file_id: photo }),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    const who = await nameOf(trx, me);
    if (b.title !== undefined && b.title !== t.title) {
      await systemMessage(trx, id, `${who} changed the group name to "${b.title}"`);
    }
    if (photo !== undefined && photo !== t.photo_file_id) {
      await systemMessage(trx, id, `${who} changed the group photo`);
      if (t.photo_file_id) await releaseFile(trx, t.photo_file_id);
    }
  });
  await announce(id);
  return getThread(me, id);
}

/** POST /v1/chats/:id/members: owner or admin, up to 20 at a time, 50 in the group. */
export async function addMembers(caller: Caller, id: string, userIds: string[]) {
  verifiedOnly(caller);
  const me = caller.userId;
  const ids = [...new Set(userIds)];
  await db.transaction().execute(async (trx) => {
    await lockGroup(trx, id);
    const role = await myRole(trx, me, id);
    if (role === 'member') throw roleNeeded('the owner or an admin');
    const already = new Set(
      (
        await trx
          .selectFrom('chat_members')
          .select('user_id')
          .where('thread_id', '=', id)
          .where('user_id', 'in', ids)
          .where('left_at', 'is', null)
          .execute()
      ).map((r) => r.user_id),
    );
    const fresh = ids.filter((u) => !already.has(u));
    if (fresh.length === 0) return;
    await assertAddable(trx, me, fresh);
    assertRoom(await memberCount(trx, id), fresh.length);
    await trx
      .insertInto('chat_members')
      .values(fresh.map((u) => ({ thread_id: id, user_id: u, role: 'member' })))
      .onConflict((oc) =>
        oc.columns(['thread_id', 'user_id']).doUpdateSet({
          left_at: null,
          role: 'member',
          joined_at: new Date(),
          last_read_message_id: null,
          muted_until: null,
        }),
      )
      .execute();
    const who = await nameOf(trx, me);
    for (const u of fresh) await systemMessage(trx, id, `${who} added ${await nameOf(trx, u)}`);
  });
  await announce(id);
  return getThread(me, id);
}

/**
 * Takes a member out (row deleted: no history, no pushes, no events). The owner leaving passes
 * ownership on; the last one out deletes the group. Returns false when the group is gone.
 */
async function dropMember(trx: Executor, id: string, userId: string): Promise<boolean> {
  const was = await trx
    .deleteFrom('chat_members')
    .where('thread_id', '=', id)
    .where('user_id', '=', userId)
    .returning('role')
    .executeTakeFirst();
  if (!was) return true;
  if ((await deleteEmptyGroup(trx, id)) === 0) {
    if (was.role === 'owner') await passOwnership(trx, id);
    return true;
  }
  return false;
}

async function deleteEmptyGroup(trx: Executor, id: string): Promise<number> {
  const t = await trx
    .selectFrom('chat_threads')
    .select('photo_file_id')
    .where('id', '=', id)
    .executeTakeFirst();
  const n = await deleteEmptyThreads(trx, [id]);
  if (n > 0 && t?.photo_file_id) await releaseFile(trx, t.photo_file_id);
  return n;
}

/** No owner left: the oldest admin, else the oldest member, becomes the owner. */
export async function passOwnership(trx: Executor, id: string): Promise<void> {
  const owner = await trx
    .selectFrom('chat_members')
    .select('user_id')
    .where('thread_id', '=', id)
    .where('role', '=', 'owner')
    .where('left_at', 'is', null)
    .executeTakeFirst();
  if (owner) return;
  const next = await trx
    .selectFrom('chat_members')
    .select('user_id')
    .where('thread_id', '=', id)
    .where('left_at', 'is', null)
    .orderBy(sql`case when role = 'admin' then 0 else 1 end`)
    .orderBy('joined_at')
    .orderBy('user_id')
    .executeTakeFirst();
  if (!next) return;
  await trx
    .updateTable('chat_members')
    .set({ role: 'owner', updated_at: new Date() })
    .where('thread_id', '=', id)
    .where('user_id', '=', next.user_id)
    .execute();
  await systemMessage(trx, id, `${await nameOf(trx, next.user_id)} is now the group owner`);
}

/** Account purge: groups that lost their owner get a new one. */
export async function repairGroupOwners(trx: Executor, threadIds: string[]): Promise<void> {
  if (threadIds.length === 0) return;
  const groups = await trx
    .selectFrom('chat_threads')
    .select('id')
    .where('id', 'in', threadIds)
    .where('kind', '=', 'group')
    .execute();
  for (const g of groups) await passOwnership(trx, g.id);
}

/** DELETE /v1/chats/:id/members/:userId: the owner removes anyone; an admin removes members. */
export async function removeMember(caller: Caller, id: string, userId: string): Promise<void> {
  const me = caller.userId;
  if (userId === me) return leaveGroup(caller, id);
  await db.transaction().execute(async (trx) => {
    await lockGroup(trx, id);
    const role = await myRole(trx, me, id);
    const theirs = await groupRoleOf(trx, userId, id);
    if (theirs === null) throw AppError.notFound('This person is not in the group.');
    if (role === 'member') throw roleNeeded('the owner or an admin');
    if (role === 'admin' && theirs !== 'member') throw roleNeeded('the owner');
    await dropMember(trx, id, userId);
    await systemMessage(trx, id, `${await nameOf(trx, me)} removed ${await nameOf(trx, userId)}`);
  });
  leaveRoom(userId, id);
  await announce(id, [userId]);
}

/** POST /v1/chats/:id/leave */
export async function leaveGroup(caller: Caller, id: string): Promise<void> {
  const me = caller.userId;
  const still = await db.transaction().execute(async (trx) => {
    await lockGroup(trx, id);
    await myRole(trx, me, id);
    const name = await nameOf(trx, me);
    const kept = await dropMember(trx, id, me);
    if (kept) await systemMessage(trx, id, `${name} left`);
    return kept;
  });
  leaveRoom(me, id);
  if (still) await announce(id, [me]);
  else publish(`user:${me}`, 'chat:group', { threadId: id, removed: true });
}

/** PUT /v1/chats/:id/members/:userId/role: owner only (admin | member). */
export async function setRole(caller: Caller, id: string, userId: string, to: 'admin' | 'member') {
  const me = caller.userId;
  await db.transaction().execute(async (trx) => {
    await lockGroup(trx, id);
    if ((await myRole(trx, me, id)) !== 'owner') throw roleNeeded('the owner');
    const theirs = await groupRoleOf(trx, userId, id);
    if (theirs === null) throw AppError.notFound('This person is not in the group.');
    if (theirs === 'owner') {
      throw AppError.businessRule('CANNOT_CHANGE_OWNER', "The owner's role can't be changed.");
    }
    if (theirs === to) return;
    await trx
      .updateTable('chat_members')
      .set({ role: to, updated_at: new Date() })
      .where('thread_id', '=', id)
      .where('user_id', '=', userId)
      .execute();
    const who = await nameOf(trx, me);
    const them = await nameOf(trx, userId);
    await systemMessage(
      trx,
      id,
      to === 'admin' ? `${who} made ${them} an admin` : `${who} removed ${them} as admin`,
    );
  });
  await announce(id);
  return getThread(me, id);
}

/** DELETE /v1/chats/:id: the owner deletes the group for everyone. */
export async function deleteGroup(caller: Caller, id: string): Promise<void> {
  const me = caller.userId;
  const members = await db.transaction().execute(async (trx) => {
    await lockGroup(trx, id);
    if ((await myRole(trx, me, id)) !== 'owner') throw roleNeeded('the owner');
    const rows = await trx
      .selectFrom('chat_members')
      .select('user_id')
      .where('thread_id', '=', id)
      .execute();
    await trx.deleteFrom('chat_members').where('thread_id', '=', id).execute();
    await deleteEmptyGroup(trx, id);
    await insertAudit(trx, {
      actorType: 'user',
      actorId: me,
      action: 'chat.group_delete',
      targetType: 'chat_thread',
      targetId: id,
      meta: { members: rows.length },
    });
    return rows.map((r) => r.user_id);
  });
  for (const u of members) {
    leaveRoom(u, id);
    publish(`user:${u}`, 'chat:group', { threadId: id, removed: true });
  }
}

/** For chat.edit: may `me` delete someone else's message here (owner / admin of a group)? */
export async function canModerate(executor: Executor, me: string, id: string): Promise<boolean> {
  const role = await groupRoleOf(executor, me, id);
  return role === 'owner' || role === 'admin';
}
