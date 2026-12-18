import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { avatarUrlFor } from '../files/files.service.js';
import { refundOnBlock } from '../open-requests/open-requests.refunds.js';
import type { BlockItem, ListBlocksQuery } from './blocks.schemas.js';

/**
 * Blocks (spec-v1 §6.1 "Privacy & blocked members"). A block hides each user from the other
 * everywhere (Nearby, search, profiles, SOS alerts; later chat and the feed). It is silent: the
 * blocked user is never told.
 */
export async function block(
  me: string,
  target: string,
): Promise<{ item: BlockItem; created: boolean }> {
  if (me === target) {
    throw AppError.businessRule('CANNOT_BLOCK_SELF', "You can't block yourself.");
  }
  const user = await db
    .selectFrom('users')
    .select(['id', 'full_name', 'avatar_file_id'])
    .where('id', '=', target)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (!user) throw AppError.notFound('User not found.');

  const inserted = await db
    .insertInto('blocks')
    .values({ blocker_id: me, blocked_id: target })
    .onConflict((oc) => oc.columns(['blocker_id', 'blocked_id']).doNothing())
    .returning('created_at')
    .executeTakeFirst();
  const row =
    inserted ??
    (await db
      .selectFrom('blocks')
      .select('created_at')
      .where('blocker_id', '=', me)
      .where('blocked_id', '=', target)
      .executeTakeFirstOrThrow());
  // Module 15d: a client blocking an advocate before writing → that advocate's credits back.
  if (inserted) {
    await refundOnBlock(me, target).catch((err: unknown) =>
      logger.error({ err, userId: me }, 'open request refund on block failed'),
    );
  }
  return {
    created: inserted !== undefined,
    item: {
      userId: user.id,
      name: user.full_name,
      photoUrl: await avatarUrlFor(user.avatar_file_id),
      blockedAt: row.created_at.toISOString(),
    },
  };
}

/** Unblock; unknown or not blocked → 404. */
export async function unblock(me: string, target: string): Promise<void> {
  const res = await db
    .deleteFrom('blocks')
    .where('blocker_id', '=', me)
    .where('blocked_id', '=', target)
    .executeTakeFirst();
  if (Number(res.numDeletedRows) === 0) throw AppError.notFound('This user is not blocked.');
}

const isIso = (v: string | null) => v !== null && !Number.isNaN(Date.parse(v));

/** GET /v1/me/blocks: people I blocked, newest first. */
export async function list(me: string, q: ListBlocksQuery) {
  const after = q.cursor ? decodeCursor(q.cursor, [isIso, isUuidValue]) : undefined;
  const rows = await db
    .selectFrom('blocks as b')
    .innerJoin('users as u', 'u.id', 'b.blocked_id')
    .select(['u.id', 'u.full_name', 'u.avatar_file_id', 'b.created_at'])
    .where('b.blocker_id', '=', me)
    .$if(after !== undefined, (qb) =>
      qb.where((eb) =>
        eb.or([
          eb('b.created_at', '<', new Date(after![0]!)),
          eb.and([eb('b.created_at', '=', new Date(after![0]!)), eb('u.id', '<', after![1]!)]),
        ]),
      ),
    )
    .orderBy('b.created_at', 'desc')
    .orderBy('u.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: await Promise.all(
      page.map(async (r) => ({
        userId: r.id,
        name: r.full_name,
        photoUrl: await avatarUrlFor(r.avatar_file_id),
        blockedAt: r.created_at.toISOString(),
      })),
    ),
    nextCursor:
      rows.length > q.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null,
  };
}
