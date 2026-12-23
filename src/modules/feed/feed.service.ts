import { sql } from 'kysely';
import { FEED, FEED_GUIDELINES } from '../../config/feed.js';
import { db } from '../../db/kysely.js';
import { isBlockedEitherWay, notBlockedSql } from '../../lib/blocks.js';
import { decodeCursor, encodeCursor, isUuidValue, type CursorValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { enforce } from '../../lib/rateLimit.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import { assertEntitlement, checkEntitlement } from '../billing/entitlements.js';
import { assertOwnFile, releaseFile, signedFile } from '../files/files.service.js';
import { notifyAdmins } from '../notifications/admin-notify.js';
import { notify } from '../notifications/notify.js';
import { insertReport } from '../reports/reports.repo.js';
import { checkText } from './feed.moderation.js';
import { personCards, unknownPerson } from './feed.people.js';
import type {
  CommentItem,
  CreateCommentBody,
  CreatePostBody,
  FeedQuery,
  PageQuery,
  PersonItem,
  PostItem,
  ReportBody,
} from './feed.schemas.js';

/**
 * Module 18b: network feed (plans/18-feed-proxy.md, FINAL DECISIONS). Routes check FEED_MODE, the
 * role (advocates) and, for actions, verification. Not visible (blocked either way, the other
 * world, deleted, removed, hidden unless mine) → 404. Posts are plain text (B-g).
 */
const postNotFound = () => AppError.notFound('Post not found.');
const commentNotFound = () => AppError.notFound('Comment not found.');
const iso = (d: Date | string) => new Date(d).toISOString();
const isTime = (v: CursorValue) => typeof v === 'string' && !Number.isNaN(Date.parse(v));
const DAY = 24 * 3600;

/** Posts I may see: live, published (or hidden and mine), author not blocked / same world. */
function visiblePosts(ex: Executor, me: string) {
  return ex
    .selectFrom('posts as p')
    .where('p.deleted_at', 'is', null)
    .where((eb) =>
      eb.or([
        eb('p.status', '=', 'published'),
        eb.and([eb('p.status', '=', 'hidden'), eb('p.author_id', '=', me)]),
      ]),
    )
    .where(notBlockedSql(me, 'p.author_id'));
}

function postColumns(ex: Executor, me: string) {
  return visiblePosts(ex, me)
    .select([
      'p.id',
      'p.author_id',
      'p.body',
      'p.tags',
      'p.media_file_ids',
      'p.like_count',
      'p.comment_count',
      'p.status',
      'p.created_at',
    ])
    .select(sql<string>`p.created_at::text`.as('created_text'))
    .select(
      sql<boolean>`exists (select 1 from post_likes pl where pl.post_id = p.id and pl.user_id = ${me}::uuid)`.as(
        'liked',
      ),
    )
    .select(
      sql<boolean>`exists (select 1 from post_saves ps where ps.post_id = p.id and ps.user_id = ${me}::uuid)`.as(
        'saved',
      ),
    );
}
type PostRow = Awaited<ReturnType<ReturnType<typeof postColumns>['executeTakeFirstOrThrow']>>;

async function toPosts(me: string, rows: PostRow[]): Promise<PostItem[]> {
  const people = await personCards(rows.map((r) => r.author_id));
  const out: PostItem[] = [];
  for (const r of rows) {
    const media = [];
    let video: PostItem['video'] = null;
    const files = [];
    for (const fileId of r.media_file_ids) files.push({ fileId, f: await signedFile(fileId) });
    const v = files.find((x) => x.f?.purpose === 'feed_video');
    if (v) {
      // Module 18d: [video, thumbnail]
      const t = files.find((x) => x.fileId !== v.fileId);
      video = {
        fileId: v.fileId,
        url: v.f?.url ?? null,
        expiresAt: v.f?.expiresAt ?? null,
        mime: v.f?.mime ?? null,
        durationSec: v.f?.durationSec ?? null,
        thumbnail: {
          fileId: t?.fileId ?? v.fileId,
          url: t?.f?.url ?? null,
          expiresAt: t?.f?.expiresAt ?? null,
          mime: t?.f?.mime ?? null,
        },
      };
    } else {
      for (const { fileId, f } of files) {
        media.push({
          fileId,
          url: f?.url ?? null,
          expiresAt: f?.expiresAt ?? null,
          mime: f?.mime ?? null,
        });
      }
    }
    out.push({
      id: r.id,
      author: people.get(r.author_id) ?? unknownPerson(r.author_id),
      body: r.body,
      tags: r.tags,
      media,
      video,
      likeCount: r.like_count,
      commentCount: r.comment_count,
      likedByMe: r.liked,
      savedByMe: r.saved,
      mine: r.author_id === me,
      underReview: r.status === 'hidden',
      createdAt: iso(r.created_at),
    });
  }
  return out;
}

function pageOf<T extends { created_text: string; id: string }>(rows: T[], limit: number) {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    page,
    nextCursor: rows.length > limit && last ? encodeCursor([last.created_text, last.id]) : null,
  };
}
const cursorOf = (c: string | undefined) =>
  c ? decodeCursor(c, [isTime, isUuidValue]) : undefined;

/** GET /v1/feed: For you / Following / District court, newest first; ?tag= filters. */
export async function listFeed(me: string, q: FeedQuery) {
  const c = cursorOf(q.cursor);
  let qb = postColumns(db, me);
  if (q.tab === 'following') {
    qb = qb.where(
      sql<boolean>`p.author_id in (select f.followee_id from follows f where f.follower_id = ${me}::uuid)`,
    );
  } else if (q.tab === 'district_court') {
    qb = qb.where(sql<boolean>`p.court_id in (
      select c2.id from courts c2
      join courts mine on mine.district = c2.district and mine.state = c2.state
      join advocate_profiles ap on ap.primary_court_id = mine.id
      where ap.user_id = ${me}::uuid)`);
  }
  if (q.tag) qb = qb.where(sql<boolean>`p.tags @> array[${q.tag}]::text[]`);
  if (c) {
    qb = qb.where(sql<boolean>`(p.created_at, p.id) < (${c[0]}::timestamptz, ${c[1]}::uuid)`);
  }
  const rows = await qb
    .orderBy('p.created_at', 'desc')
    .orderBy('p.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const { page, nextCursor } = pageOf(rows, q.limit);
  return { items: await toPosts(me, page), nextCursor };
}

/** GET /v1/users/:id/posts (profile tab). */
export async function listUserPosts(me: string, userId: string, q: PageQuery) {
  const target = await db
    .selectFrom('users')
    .select(['id', 'role'])
    .where('id', '=', userId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (!target || target.role !== 'advocate' || (await isBlockedEitherWay(db, me, userId))) {
    throw AppError.notFound('Advocate not found.');
  }
  const c = cursorOf(q.cursor);
  const rows = await postColumns(db, me)
    .where('p.author_id', '=', userId)
    .$if(c !== undefined, (qb) =>
      qb.where(sql<boolean>`(p.created_at, p.id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('p.created_at', 'desc')
    .orderBy('p.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const { page, nextCursor } = pageOf(rows, q.limit);
  return { items: await toPosts(me, page), nextCursor };
}

/** GET /v1/me/saved-posts: newest save first. */
export async function listSaved(me: string, q: PageQuery) {
  const c = cursorOf(q.cursor);
  const rows = await postColumns(db, me)
    .innerJoin('post_saves as s', (j) => j.onRef('s.post_id', '=', 'p.id').on('s.user_id', '=', me))
    .select(sql<string>`s.created_at::text`.as('saved_text'))
    .$if(c !== undefined, (qb) =>
      qb.where(sql<boolean>`(s.created_at, p.id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('s.created_at', 'desc')
    .orderBy('p.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: await toPosts(me, page),
    nextCursor: rows.length > q.limit && last ? encodeCursor([last.saved_text, last.id]) : null,
  };
}

export async function getPost(me: string, id: string): Promise<PostItem> {
  const row = await postColumns(db, me).where('p.id', '=', id).executeTakeFirst();
  if (!row) throw postNotFound();
  return (await toPosts(me, [row]))[0]!;
}

/** GET /v1/feed/guidelines */
export async function guidelines(me: string) {
  const row = await db
    .selectFrom('advocate_profiles')
    .select('feed_guidelines_version')
    .where('user_id', '=', me)
    .executeTakeFirst();
  return { ...FEED_GUIDELINES, acceptedVersion: row?.feed_guidelines_version ?? null };
}

const field = (path: string, message: string) =>
  AppError.validation([{ location: 'body', path, message, code: 'custom' }]);
const premiumOnly = () =>
  AppError.forbidden('Video posts need Advo360 Premium.', 'PREMIUM_REQUIRED');

/** POST /v1/posts */
export async function createPost(
  me: string,
  b: CreatePostBody,
  opts: { premium: boolean },
): Promise<PostItem> {
  // Module 18d: a video post = videoFileId + thumbnailFileId, never with photos.
  const hasVideo = b.videoFileId !== undefined || b.thumbnailFileId !== undefined;
  if (hasVideo) {
    if (!b.videoFileId) throw field('videoFileId', 'Add the video for this thumbnail.');
    if (!b.thumbnailFileId) throw field('thumbnailFileId', 'A video post needs a thumbnail image.');
    if (b.mediaFileIds.length) {
      throw field('mediaFileIds', 'A post has either up to 4 photos or 1 video, not both.');
    }
    if (b.isVideo) throw field('isVideo', 'Leave isVideo out when you send videoFileId.');
    if (b.videoFileId === b.thumbnailFileId) {
      throw field('thumbnailFileId', 'The thumbnail must be a separate image.');
    }
  }
  if (b.isVideo && !opts.premium) throw premiumOnly();
  const body = b.body?.trim() ? b.body : null;
  if (!body && b.mediaFileIds.length === 0 && !hasVideo) {
    throw field('body', 'Write something or add a photo.');
  }
  if (new Set(b.mediaFileIds).size !== b.mediaFileIds.length) {
    throw field('mediaFileIds', 'The same file is listed twice.');
  }
  checkText(body, 'post');
  checkText(b.tags.join(' '), 'post');
  const profile = await db
    .selectFrom('advocate_profiles')
    .select(['feed_guidelines_version', 'primary_court_id'])
    .where('user_id', '=', me)
    .executeTakeFirstOrThrow();
  const accepting = profile.feed_guidelines_version !== FEED_GUIDELINES.version;
  if (accepting && b.guidelinesAccepted !== true) {
    throw AppError.businessRule(
      'GUIDELINES_NOT_ACCEPTED',
      'Please read and accept the community guidelines before your first post.',
      { version: FEED_GUIDELINES.version },
    );
  }
  for (const fileId of b.mediaFileIds) {
    const file = await assertOwnFile(me, fileId, 'post_media', 'mediaFileIds');
    if (file.mime.startsWith('video/') && !(b.isVideo && opts.premium)) throw premiumOnly();
  }
  if (hasVideo) {
    await assertOwnFile(me, b.videoFileId!, 'feed_video', 'videoFileId');
    await assertOwnFile(me, b.thumbnailFileId!, 'feed_video_thumb', 'thumbnailFileId');
  }
  const fileIds = hasVideo ? [b.videoFileId!, b.thumbnailFileId!] : b.mediaFileIds;
  if (fileIds.length) {
    const used = await db
      .selectFrom('posts')
      .select('id')
      .where(sql<boolean>`media_file_ids && ${sql.val(fileIds)}::uuid[]`)
      .executeTakeFirst();
    if (used) {
      throw hasVideo
        ? field('videoFileId', 'This video is already used in another post.')
        : field('mediaFileIds', 'This photo is already used in another post.');
    }
  }
  // Before the daily post limit, so a refused video does not use one up.
  if (hasVideo) await checkEntitlement(me, 'videoPostsPerMonth');
  await enforce(
    `feed-post:${me}`,
    FEED.postsPerDay,
    DAY,
    'Too many posts today. Please try again tomorrow.',
  );
  const id = await db.transaction().execute(async (trx) => {
    if (hasVideo) {
      // One video post at a time per author, so two at once can't both pass the monthly count.
      await trx
        .selectFrom('advocate_profiles')
        .select('user_id')
        .where('user_id', '=', me)
        .forUpdate()
        .execute();
      await assertEntitlement(trx, me, 'videoPostsPerMonth');
    }
    if (accepting) {
      await trx
        .updateTable('advocate_profiles')
        .set({
          feed_guidelines_version: FEED_GUIDELINES.version,
          feed_guidelines_accepted_at: new Date(),
        })
        .where('user_id', '=', me)
        .execute();
    }
    const row = await trx
      .insertInto('posts')
      .values({
        author_id: me,
        body,
        tags: [...new Set(b.tags)],
        media_file_ids: fileIds,
        is_video: b.isVideo || hasVideo,
        court_id: profile.primary_court_id,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  return getPost(me, id);
}

/** DELETE /v1/posts/:id (author). */
export async function deletePost(me: string, id: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const res = await trx
      .updateTable('posts')
      .set({ deleted_at: new Date(), updated_at: new Date() })
      .where('id', '=', id)
      .where('author_id', '=', me)
      .where('deleted_at', 'is', null)
      .where('status', '!=', 'removed')
      .executeTakeFirst();
    if (Number(res.numUpdatedRows) === 0) throw postNotFound();
    await releaseVideoFiles(trx, id);
  });
}

/**
 * Module 18d: a deleted / removed post's video + thumbnail are released (soft delete + storage
 * quota back); the hourly files cleanup removes the bytes. Photos keep today's behaviour.
 */
async function releaseVideoFiles(trx: Executor, postId: string): Promise<void> {
  const p = await trx
    .selectFrom('posts')
    .select('media_file_ids')
    .where('id', '=', postId)
    .executeTakeFirst();
  if (!p?.media_file_ids.length) return;
  const files = await trx
    .selectFrom('files')
    .select('id')
    .where('id', 'in', p.media_file_ids)
    .where('purpose', 'in', ['feed_video', 'feed_video_thumb'])
    .where('deleted_at', 'is', null)
    .execute();
  for (const f of files) await releaseFile(trx, f.id);
}

/** A published post I may act on (like, save, comment), locked when asked. */
async function actionablePost(ex: Executor, me: string, id: string) {
  const row = await visiblePosts(ex, me)
    .select(['p.id', 'p.author_id', 'p.status'])
    .where('p.id', '=', id)
    .executeTakeFirst();
  if (!row) throw postNotFound();
  return row;
}

export async function addDigestItem(
  ex: Executor,
  item: { userId: string; type: string; actorId: string; postId?: string | null },
): Promise<void> {
  if (item.userId === item.actorId) return;
  await ex
    .insertInto('network_digest_items')
    .values({
      user_id: item.userId,
      type: item.type,
      actor_id: item.actorId,
      post_id: item.postId ?? null,
    })
    .execute();
}

/** POST /v1/posts/:id/like (idempotent). */
export async function likePost(me: string, id: string): Promise<void> {
  await enforce(`feed-like:${me}`, FEED.likesPerHour, 3600, 'Too many likes. Please slow down.');
  await db.transaction().execute(async (trx) => {
    const post = await actionablePost(trx, me, id);
    if (post.status !== 'published') throw postNotFound();
    const added = await trx
      .insertInto('post_likes')
      .values({ post_id: id, user_id: me })
      .onConflict((oc) => oc.columns(['post_id', 'user_id']).doNothing())
      .returning('post_id')
      .executeTakeFirst();
    if (!added) return;
    await trx
      .updateTable('posts')
      .set({ like_count: sql`like_count + 1` })
      .where('id', '=', id)
      .execute();
    await addDigestItem(trx, {
      userId: post.author_id,
      type: 'network.likes',
      actorId: me,
      postId: id,
    });
  });
}

/** DELETE /v1/posts/:id/like (idempotent). */
export async function unlikePost(me: string, id: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await actionablePost(trx, me, id);
    const gone = await trx
      .deleteFrom('post_likes')
      .where('post_id', '=', id)
      .where('user_id', '=', me)
      .executeTakeFirst();
    if (Number(gone.numDeletedRows) === 0) return;
    await trx
      .updateTable('posts')
      .set({ like_count: sql`greatest(like_count - 1, 0)` })
      .where('id', '=', id)
      .execute();
    await trx
      .deleteFrom('network_digest_items')
      .where('post_id', '=', id)
      .where('actor_id', '=', me)
      .where('type', '=', 'network.likes')
      .where('sent_at', 'is', null)
      .execute();
  });
}

/** POST / DELETE /v1/posts/:id/save (idempotent). */
export async function savePost(me: string, id: string, save: boolean): Promise<void> {
  await actionablePost(db, me, id);
  if (save) {
    await db
      .insertInto('post_saves')
      .values({ post_id: id, user_id: me })
      .onConflict((oc) => oc.columns(['post_id', 'user_id']).doNothing())
      .execute();
  } else {
    await db.deleteFrom('post_saves').where('post_id', '=', id).where('user_id', '=', me).execute();
  }
}

/** GET /v1/posts/:id/likes: people (blocked either way left out), newest first. */
export async function listLikes(me: string, id: string, q: PageQuery) {
  await actionablePost(db, me, id);
  const c = cursorOf(q.cursor);
  const rows = await db
    .selectFrom('post_likes as l')
    .select(['l.user_id as id', 'l.created_at'])
    .select(sql<string>`l.created_at::text`.as('created_text'))
    .where('l.post_id', '=', id)
    .where(notBlockedSql(me, 'l.user_id'))
    .$if(c !== undefined, (qb) =>
      qb.where(sql<boolean>`(l.created_at, l.user_id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('l.created_at', 'desc')
    .orderBy('l.user_id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const { page, nextCursor } = pageOf(rows, q.limit);
  return { items: await toPeople(page), nextCursor };
}

export async function toPeople(rows: { id: string; created_at: Date | string }[]) {
  const people = await personCards(rows.map((r) => r.id));
  return rows.map((r): PersonItem => ({
    ...(people.get(r.id) ?? unknownPerson(r.id)),
    at: iso(r.created_at),
  }));
}

// --- comments ---------------------------------------------------------------------------------

function visibleComments(ex: Executor, me: string) {
  return ex
    .selectFrom('post_comments as c')
    .innerJoin('posts as cp', 'cp.id', 'c.post_id')
    .select(['c.id', 'c.post_id', 'c.author_id', 'c.body', 'c.status', 'c.created_at'])
    .select(['cp.author_id as post_author'])
    .select(sql<string>`c.created_at::text`.as('created_text'))
    .where('c.deleted_at', 'is', null)
    .where((eb) =>
      eb.or([
        eb('c.status', '=', 'published'),
        eb.and([eb('c.status', '=', 'hidden'), eb('c.author_id', '=', me)]),
      ]),
    )
    .where(notBlockedSql(me, 'c.author_id'));
}
type CommentRow = Awaited<
  ReturnType<ReturnType<typeof visibleComments>['executeTakeFirstOrThrow']>
>;

async function toComments(me: string, rows: CommentRow[]): Promise<CommentItem[]> {
  const people = await personCards(rows.map((r) => r.author_id));
  return rows.map((r) => ({
    id: r.id,
    postId: r.post_id,
    author: people.get(r.author_id) ?? unknownPerson(r.author_id),
    body: r.body,
    mine: r.author_id === me,
    canDelete: r.author_id === me || r.post_author === me,
    underReview: r.status === 'hidden',
    createdAt: iso(r.created_at),
  }));
}

/** GET /v1/posts/:id/comments: flat, oldest first (newest last). */
export async function listComments(me: string, postId: string, q: PageQuery) {
  await actionablePost(db, me, postId);
  const c = cursorOf(q.cursor);
  const rows = await visibleComments(db, me)
    .where('c.post_id', '=', postId)
    .$if(c !== undefined, (qb) =>
      qb.where(sql<boolean>`(c.created_at, c.id) > (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('c.created_at', 'asc')
    .orderBy('c.id', 'asc')
    .limit(q.limit + 1)
    .execute();
  const { page, nextCursor } = pageOf(rows, q.limit);
  return { items: await toComments(me, page), nextCursor };
}

/** POST /v1/posts/:id/comments */
export async function createComment(
  me: string,
  postId: string,
  b: CreateCommentBody,
): Promise<CommentItem> {
  checkText(b.body, 'comment');
  await enforce(
    `feed-comment:${me}`,
    FEED.commentsPerHour,
    3600,
    'Too many comments. Please try again later.',
  );
  const id = await db.transaction().execute(async (trx) => {
    const post = await actionablePost(trx, me, postId);
    if (post.status !== 'published') throw postNotFound();
    const row = await trx
      .insertInto('post_comments')
      .values({ post_id: postId, author_id: me, body: b.body })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .updateTable('posts')
      .set({ comment_count: sql`comment_count + 1` })
      .where('id', '=', postId)
      .execute();
    await addDigestItem(trx, {
      userId: post.author_id,
      type: 'network.comments',
      actorId: me,
      postId,
    });
    return row.id;
  });
  const row = await visibleComments(db, me).where('c.id', '=', id).executeTakeFirstOrThrow();
  return (await toComments(me, [row]))[0]!;
}

/** DELETE /v1/comments/:id: the comment's author, or the post's author. */
export async function deleteComment(me: string, id: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const c = await visibleComments(trx, me).where('c.id', '=', id).executeTakeFirst();
    if (!c || (c.author_id !== me && c.post_author !== me)) throw commentNotFound();
    await actionablePost(trx, me, c.post_id);
    await trx
      .updateTable('post_comments')
      .set({ deleted_at: new Date(), updated_at: new Date() })
      .where('id', '=', id)
      .execute();
    if (c.status === 'published') await bumpComments(trx, c.post_id, -1);
  });
}

async function bumpComments(ex: Executor, postId: string, by: 1 | -1) {
  await ex
    .updateTable('posts')
    .set({ comment_count: sql`greatest(comment_count + ${by}, 0)` })
    .where('id', '=', postId)
    .execute();
}

// --- reports + moderation -----------------------------------------------------------------------

type Target = 'post' | 'comment';

/** POST /v1/posts/:id/report, /v1/comments/:id/report. 3 different reporters → hidden. */
export async function reportContent(me: string, type: Target, id: string, b: ReportBody) {
  let author: string;
  if (type === 'post') {
    const p = await visiblePosts(db, me)
      .select(['p.author_id'])
      .where('p.id', '=', id)
      .executeTakeFirst();
    if (!p) throw postNotFound();
    author = p.author_id;
  } else {
    const c = await visibleComments(db, me).where('c.id', '=', id).executeTakeFirst();
    if (!c) throw commentNotFound();
    await actionablePost(db, me, c.post_id);
    author = c.author_id;
  }
  if (author === me) {
    throw AppError.businessRule('CANNOT_REPORT_OWN', `You can't report your own ${type}.`);
  }
  await enforce(
    `feed-report:${me}`,
    FEED.reportsPerDay,
    DAY,
    'Too many reports today. Please try again tomorrow.',
  );
  const out = await db.transaction().execute(async (trx) => {
    const r = await insertReport(trx, {
      reporterId: me,
      targetType: type,
      targetId: id,
      reason: b.reason,
      note: b.note ?? null,
    });
    if (!r.created) return { ...r, hidden: false };
    const n = await trx
      .selectFrom('reports')
      .select(sql<string>`count(distinct reporter_id)`.as('n'))
      .where('target_type', '=', type)
      .where('target_id', '=', id)
      .where('status', '=', 'open')
      .executeTakeFirstOrThrow();
    let hidden = false;
    if (Number(n.n) >= FEED.autoHideReporters) hidden = await hideTx(trx, type, id);
    return { ...r, hidden };
  });
  if (out.created) {
    await notifyAdmins('content.reported', {
      data: { reportId: out.id, ...(type === 'post' ? { postId: id } : { commentId: id }) },
      dedupeKey: `content.reported:${out.id}`,
    });
  }
  return { reportId: out.id, created: out.created };
}

async function hideTx(trx: Executor, type: Target, id: string): Promise<boolean> {
  const now = new Date();
  if (type === 'post') {
    const r = await trx
      .updateTable('posts')
      .set({ status: 'hidden', hidden_at: now, updated_at: now })
      .where('id', '=', id)
      .where('status', '=', 'published')
      .executeTakeFirst();
    return Number(r.numUpdatedRows) > 0;
  }
  const c = await trx
    .updateTable('post_comments')
    .set({ status: 'hidden', hidden_at: now, updated_at: now })
    .where('id', '=', id)
    .where('status', '=', 'published')
    .returning('post_id')
    .executeTakeFirst();
  if (!c) return false;
  await bumpComments(trx, c.post_id, -1);
  return true;
}

/** Admin report view: only the post / comment and its author (never the feed around it). */
export async function reportedPost(id: string) {
  const p = await db
    .selectFrom('posts as p')
    .innerJoin('users as u', 'u.id', 'p.author_id')
    .select(['p.id', 'p.body', 'p.tags', 'p.media_file_ids', 'p.status', 'p.created_at'])
    .select(['p.deleted_at', 'u.id as author_id', 'u.full_name'])
    .where('p.id', '=', id)
    .executeTakeFirst();
  if (!p) return null;
  const media = [];
  for (const fileId of p.media_file_ids) {
    const f = await signedFile(fileId);
    media.push({ fileId, url: f?.url ?? null, expiresAt: f?.expiresAt ?? null });
  }
  return {
    id: p.id,
    body: p.body,
    tags: p.tags,
    media,
    status: p.status as 'published' | 'hidden' | 'removed',
    deleted: p.deleted_at !== null,
    author: { id: p.author_id, name: p.full_name },
    createdAt: iso(p.created_at),
  };
}

export async function reportedComment(id: string) {
  const c = await db
    .selectFrom('post_comments as c')
    .innerJoin('users as u', 'u.id', 'c.author_id')
    .select(['c.id', 'c.post_id', 'c.body', 'c.status', 'c.created_at', 'c.deleted_at'])
    .select(['u.id as author_id', 'u.full_name'])
    .where('c.id', '=', id)
    .executeTakeFirst();
  if (!c) return null;
  return {
    id: c.id,
    postId: c.post_id,
    body: c.body,
    status: c.status as 'published' | 'hidden' | 'removed',
    deleted: c.deleted_at !== null,
    author: { id: c.author_id, name: c.full_name },
    createdAt: iso(c.created_at),
  };
}

type Actor = { adminId: string; ip: string | null };

/** Moderator `remove`: status removed (audited). Returns the author to tell, if any. */
export async function removeContentTx(
  trx: Executor,
  type: Target,
  id: string,
  actor: Actor,
): Promise<{ authorId: string; type: Target; id: string } | null> {
  const now = new Date();
  const table = type === 'post' ? 'posts' : 'post_comments';
  const before = await trx
    .selectFrom(table)
    .select(['author_id', 'status', 'deleted_at'])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  if (!before || before.status === 'removed') return null;
  const row = await trx
    .updateTable(table)
    .set({ status: 'removed', removed_at: now, updated_at: now })
    .where('id', '=', id)
    .returning(type === 'post' ? ['id'] : ['id', 'post_id'])
    .executeTakeFirstOrThrow();
  if (type === 'comment' && before.status === 'published' && before.deleted_at === null) {
    await bumpComments(trx, (row as { post_id: string }).post_id, -1);
  }
  if (type === 'post') await releaseVideoFiles(trx, id);
  await insertAudit(trx, {
    actorType: 'admin',
    actorId: actor.adminId,
    action: `${type}.remove`,
    targetType: type,
    targetId: id,
    ip: actor.ip,
    meta: {},
  });
  return before.deleted_at === null ? { authorId: before.author_id, type, id } : null;
}

/** Moderator `dismiss` on a hidden item: published again (audited). */
export async function restoreContentTx(
  trx: Executor,
  type: Target,
  id: string,
  actor: Actor,
): Promise<void> {
  const now = new Date();
  if (type === 'post') {
    const r = await trx
      .updateTable('posts')
      .set({ status: 'published', hidden_at: null, updated_at: now })
      .where('id', '=', id)
      .where('status', '=', 'hidden')
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) return;
  } else {
    const c = await trx
      .updateTable('post_comments')
      .set({ status: 'published', hidden_at: null, updated_at: now })
      .where('id', '=', id)
      .where('status', '=', 'hidden')
      .returning(['post_id', 'deleted_at'])
      .executeTakeFirst();
    if (!c) return;
    if (c.deleted_at === null) await bumpComments(trx, c.post_id, 1);
  }
  await insertAudit(trx, {
    actorType: 'admin',
    actorId: actor.adminId,
    action: `${type}.restore`,
    targetType: type,
    targetId: id,
    ip: actor.ip,
    meta: {},
  });
}

/** After the transaction: tell the author (immediate, not batched; never the text). */
export async function announceContentRemoved(out: { authorId: string; type: Target; id: string }) {
  await notify('post.removed', {
    recipients: [out.authorId],
    data: { kind: out.type, [out.type === 'post' ? 'postId' : 'commentId']: out.id },
    dedupeKey: `post.removed:${out.id}`,
  });
}

// --- digest (one push per type per user per hour, counts only) ----------------------------------

/** Runner, hourly: `network.*` digest pushes with counts; marks the items sent. */
export async function runNetworkDigest(): Promise<{ users: number; pushes: number }> {
  const items = await db
    .selectFrom('network_digest_items')
    .select(['id', 'user_id', 'type', 'actor_id'])
    .where('sent_at', 'is', null)
    .orderBy('created_at')
    .limit(5000)
    .execute();
  if (items.length === 0) return { users: 0, pushes: 0 };
  const groups = new Map<string, { userId: string; type: string; count: number }>();
  for (const i of items) {
    const key = `${i.user_id}|${i.type}`;
    const g = groups.get(key) ?? { userId: i.user_id, type: i.type, count: 0 };
    g.count += 1;
    groups.set(key, g);
  }
  await db
    .updateTable('network_digest_items')
    .set({ sent_at: new Date() })
    .where(
      'id',
      'in',
      items.map((i) => i.id),
    )
    .execute();
  const hour = Math.floor(Date.now() / 3_600_000);
  for (const g of groups.values()) {
    await notify(g.type as 'network.likes', {
      recipients: [g.userId],
      data: { count: g.count },
      dedupeKey: `${g.type}:${hour}`,
    });
  }
  return { users: new Set(items.map((i) => i.user_id)).size, pushes: groups.size };
}

// --- retention (purge.feed) + account purge -------------------------------------------------------

const daysAgo = (d: number) => sql<Date>`now() - make_interval(days => ${d})`;

export async function countFeedToPurge() {
  const n = async (q: Promise<{ n: string } | undefined>) => Number((await q)?.n ?? 0);
  const posts = await n(
    db
      .selectFrom('posts')
      .select(sql<string>`count(*)`.as('n'))
      .where((eb) =>
        eb.or([
          eb('deleted_at', '<', daysAgo(FEED.deletedPurgeDays)),
          eb('removed_at', '<', daysAgo(FEED.removedPurgeDays)),
        ]),
      )
      .executeTakeFirst(),
  );
  const comments = await n(
    db
      .selectFrom('post_comments')
      .select(sql<string>`count(*)`.as('n'))
      .where((eb) =>
        eb.or([
          eb('deleted_at', '<', daysAgo(FEED.deletedPurgeDays)),
          eb('removed_at', '<', daysAgo(FEED.removedPurgeDays)),
        ]),
      )
      .executeTakeFirst(),
  );
  const digest = await n(
    db
      .selectFrom('network_digest_items')
      .select(sql<string>`count(*)`.as('n'))
      .where('sent_at', '<', daysAgo(FEED.digestKeepDays))
      .executeTakeFirst(),
  );
  const declined = await n(
    db
      .selectFrom('connections')
      .select(sql<string>`count(*)`.as('n'))
      .where('status', '=', 'declined')
      .where('responded_at', '<', daysAgo(FEED.declinedResendDays))
      .executeTakeFirst(),
  );
  return {
    wouldDeletePosts: posts,
    wouldDeleteComments: comments,
    wouldDeleteDigestItems: digest,
    wouldDeleteDeclinedConnections: declined,
  };
}

export async function purgeFeed() {
  const del = async (q: Promise<{ numDeletedRows: bigint }>) => Number((await q).numDeletedRows);
  const comments = await del(
    db
      .deleteFrom('post_comments')
      .where((eb) =>
        eb.or([
          eb('deleted_at', '<', daysAgo(FEED.deletedPurgeDays)),
          eb('removed_at', '<', daysAgo(FEED.removedPurgeDays)),
        ]),
      )
      .executeTakeFirstOrThrow(),
  );
  const posts = await del(
    db
      .deleteFrom('posts')
      .where((eb) =>
        eb.or([
          eb('deleted_at', '<', daysAgo(FEED.deletedPurgeDays)),
          eb('removed_at', '<', daysAgo(FEED.removedPurgeDays)),
        ]),
      )
      .executeTakeFirstOrThrow(),
  );
  const digestItems = await del(
    db
      .deleteFrom('network_digest_items')
      .where('sent_at', '<', daysAgo(FEED.digestKeepDays))
      .executeTakeFirstOrThrow(),
  );
  const declinedConnections = await del(
    db
      .deleteFrom('connections')
      .where('status', '=', 'declined')
      .where('responded_at', '<', daysAgo(FEED.declinedResendDays))
      .executeTakeFirstOrThrow(),
  );
  return { posts, comments, digestItems, declinedConnections };
}

/**
 * Account purge, before the user row goes (FK cascades delete their likes, comments, posts,
 * follows and connections): fix the counters on other people's posts, and the connection counts.
 */
export async function forgetFeedActivityOf(trx: Executor, userId: string): Promise<void> {
  await sql`
    update posts p set like_count = greatest(p.like_count - 1, 0)
    from post_likes l where l.post_id = p.id and l.user_id = ${userId}::uuid
      and p.author_id <> ${userId}::uuid`.execute(trx);
  await sql`
    update posts p set comment_count = greatest(p.comment_count - x.n, 0)
    from (select post_id, count(*)::int n from post_comments
          where author_id = ${userId}::uuid and status = 'published' and deleted_at is null
          group by post_id) x
    where x.post_id = p.id and p.author_id <> ${userId}::uuid`.execute(trx);
  await sql`
    update advocate_profiles ap set stats_connections = greatest(ap.stats_connections - 1, 0)
    from connections c
    where c.status = 'accepted'
      and ((c.requester_id = ${userId}::uuid and ap.user_id = c.addressee_id)
        or (c.addressee_id = ${userId}::uuid and ap.user_id = c.requester_id))`.execute(trx);
}
