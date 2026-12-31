import { sql } from 'kysely';
import { env } from '../../config/env.js';
import { LEGAL_NEWS } from '../../config/legal-news.js';
import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { istMidnight, todayIst } from '../../lib/istDate.js';
import { logger } from '../../lib/logger.js';
import { containsPattern } from '../../lib/search.js';
import * as storage from '../../lib/storage.js';
import { uuidv7 } from '../../lib/uuid.js';
import { insertAudit } from '../audit/audit.repo.js';
import { publisherNotBlocked } from './news.app.js';
import type { Executor } from '../auth/auth.repo.js';
import * as filesRepo from '../files/files.repo.js';
import { releaseFile, signedFile } from '../files/files.service.js';
import { notify } from '../notifications/notify.js';
import type {
  AdminUpdate,
  AdminUpdatesQuery,
  AdminUploadBody,
  BookmarkBody,
  BookmarkItem,
  BookmarksQuery,
  BulkResult,
  CreateUpdateBody,
  ListUpdatesQuery,
  PublishBody,
  UpdateCard,
  UpdateDetail,
  UpdateUpdateBody,
} from './library.schemas.js';

/**
 * Legal updates (plans/20-library.md, reduced scope of 17 Dec): written by our editors in our own
 * words (no scraping, no copied news), draft → published → archived, every edit a new version with
 * the old content kept, audited. Read by every signed-in user; shown on the home page.
 */
export interface Actor {
  adminId: string;
  /** Module 20d: blogs are their author's (super: all); news review is moderator + super. */
  roles: readonly string[];
  ip: string | null;
}
const notFound = () => AppError.notFound('Update not found.');
const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());
const isTime = (v: string | null) => v !== null && !Number.isNaN(Date.parse(v));
const readMins = (md: string) => Math.max(1, Math.round(md.split(/\s+/).length / 200));

const rows = (executor: Executor) =>
  executor
    .selectFrom('legal_updates as u')
    .leftJoin('files as f', (j) => j.onRef('f.id', '=', 'u.file_id').on('f.deleted_at', 'is', null))
    .leftJoin('admin_users as au', 'au.id', 'u.created_by')
    .selectAll('u')
    .select(['f.size_bytes as file_size', 'f.sha256 as file_sha256', 'au.name as author_name'])
    .select([
      sql<string>`u.published_at::text`.as('published_text'),
      sql<string>`u.created_at::text`.as('created_text'),
    ]);
type Row = Awaited<ReturnType<ReturnType<typeof rows>['executeTakeFirstOrThrow']>>;

const fileOf = (r: Row) =>
  r.file_id && r.file_size !== null
    ? { id: r.file_id, sizeBytes: Number(r.file_size), sha256: r.file_sha256 ?? '' }
    : null;

let showImagesOverride: boolean | null = null;
/** Tests only: LEGAL_NEWS_SHOW_IMAGES without restarting. */
export function setNewsShowImagesForTests(v: boolean | null): void {
  showImagesOverride = v;
}
const showImages = () => showImagesOverride ?? env.LEGAL_NEWS_SHOW_IMAGES;

type Cover = NonNullable<UpdateCard['coverImage']>;
/** Module 20d: short-lived signed links for the blogs' cover images. */
async function coversOf(list: Row[]): Promise<Map<string, Cover>> {
  const out = new Map<string, Cover>();
  for (const r of list) {
    if (!r.cover_file_id || out.has(r.cover_file_id)) continue;
    const f = await signedFile(r.cover_file_id);
    if (f)
      out.set(r.cover_file_id, {
        fileId: r.cover_file_id,
        url: f.url,
        expiresAt: f.expiresAt,
        mime: f.mime,
      });
  }
  return out;
}
const authorOf = (r: Row) =>
  r.source_type !== 'news' && r.created_by && r.author_name !== null
    ? { id: r.created_by, name: r.author_name }
    : null;
const coverOf = (r: Row, covers: Map<string, Cover>) =>
  r.source_type !== 'news' && r.cover_file_id ? (covers.get(r.cover_file_id) ?? null) : null;

function toCard(r: Row, bookmarked: boolean, covers: Map<string, Cover>): UpdateCard {
  const news = r.source_type === 'news';
  const cover = coverOf(r, covers);
  return {
    id: r.id,
    title: r.title,
    category: r.category as UpdateCard['category'],
    source: r.source,
    excerpt: r.excerpt,
    court: r.court,
    readMins: r.read_mins ?? 1,
    publishedAt: iso(r.published_at)!,
    bookmarked,
    sourceType: news ? 'news' : 'editorial',
    publisher: r.source,
    originalUrl: r.source_url,
    imageUrl: news ? (showImages() ? r.image_url : null) : (cover?.url ?? null),
    attribution: news ? LEGAL_NEWS.attribution : null,
    author: authorOf(r),
    coverImage: cover,
  };
}

function toDetail(r: Row, bookmarked: boolean, covers: Map<string, Cover>): UpdateDetail {
  return {
    ...toCard(r, bookmarked, covers),
    bodyMd: r.body_md,
    sourceUrl: r.source_url,
    file: fileOf(r),
    updatedAt: iso(r.updated_at)!,
  };
}

function toAdmin(r: Row, covers: Map<string, Cover>): AdminUpdate {
  const cover = coverOf(r, covers);
  return {
    id: r.id,
    title: r.title,
    category: r.category as AdminUpdate['category'],
    source: r.source,
    excerpt: r.excerpt,
    court: r.court,
    readMins: r.read_mins ?? 1,
    bodyMd: r.body_md,
    sourceUrl: r.source_url,
    file: fileOf(r),
    status: r.status as AdminUpdate['status'],
    version: r.version,
    publishedAt: iso(r.published_at),
    notifiedAt: iso(r.notified_at),
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
    sourceType: r.source_type === 'news' ? 'news' : 'editorial',
    publisher: r.source,
    originalUrl: r.source_url,
    imageUrl: r.source_type === 'news' ? r.image_url : (cover?.url ?? null),
    attribution: r.source_type === 'news' ? LEGAL_NEWS.attribution : null,
    author: authorOf(r),
    coverImage: cover,
    matchedSearch: r.matched_search,
    importedAt: iso(r.imported_at),
    reviewedAt: iso(r.reviewed_at),
    rejectReason: r.reject_reason,
    content: r.content_text,
    bodyAvailable: r.body_available === true && r.content_text !== null,
    metaTitle: r.meta_title,
    metaDescription: r.meta_description,
    canonicalUrl: r.canonical_url,
    metaLinks: (r.meta_links ?? []) as { label: string; url: string }[],
  };
}

async function bookmarkedSet(userId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const found = await db
    .selectFrom('bookmarks')
    .select('target_id')
    .where('user_id', '=', userId)
    .where('target_type', '=', 'legal_update')
    .where('target_id', 'in', ids)
    .execute();
  return new Set(found.map((b) => b.target_id));
}

// ---------------------------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------------------------

/** GET /v1/updates: published, newest first. */
export async function listUpdates(me: string, q: ListUpdatesQuery) {
  const c = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : undefined;
  const like = q.q ? containsPattern(q.q) : undefined;
  const found = await rows(db)
    .where('u.status', '=', 'published')
    .where(publisherNotBlocked('u'))
    .$if(q.sourceType !== undefined, (qb) => qb.where('u.source_type', '=', q.sourceType!))
    .$if(q.category !== undefined, (qb) => qb.where('u.category', '=', q.category!))
    .$if(like !== undefined, (qb) =>
      qb.where((eb) =>
        eb.or([
          eb('u.title', 'ilike', like!),
          eb('u.excerpt', 'ilike', like!),
          eb('u.court', 'ilike', like!),
        ]),
      ),
    )
    .$if(c !== undefined, (qb) =>
      qb.where(sql<boolean>`(u.published_at, u.id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('u.published_at', 'desc')
    .orderBy('u.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = found.slice(0, q.limit);
  const saved = await bookmarkedSet(
    me,
    page.map((r) => r.id),
  );
  const last = page.at(-1);
  const covers = await coversOf(page);
  return {
    items: page.map((r) => toCard(r, saved.has(r.id), covers)),
    nextCursor:
      found.length > q.limit && last ? encodeCursor([last.published_text, last.id]) : null,
  };
}

/** GET /v1/updates/:id: published only. */
export async function getUpdate(me: string, id: string): Promise<UpdateDetail> {
  const r = await rows(db)
    .where('u.id', '=', id)
    .where('u.status', '=', 'published')
    .where(publisherNotBlocked('u'))
    .executeTakeFirst();
  if (!r) throw notFound();
  return toDetail(r, (await bookmarkedSet(me, [id])).has(id), await coversOf([r]));
}

/** True when the file belongs to a published update (any signed-in user may open it). */
export async function isPublishedUpdateFile(executor: Executor, fileId: string) {
  const r = await executor
    .selectFrom('legal_updates')
    .select('id')
    .where((eb) => eb.or([eb('file_id', '=', fileId), eb('cover_file_id', '=', fileId)]))
    .where('status', '=', 'published')
    .executeTakeFirst();
  return r !== undefined;
}

// --- Bookmarks ----------------------------------------------------------------------------------

/** POST /v1/bookmarks: a published update; again → the same, `created: false`. */
export async function addBookmark(me: string, b: BookmarkBody) {
  await getUpdate(me, b.targetId);
  const inserted = await db
    .insertInto('bookmarks')
    .values({ user_id: me, target_type: b.targetType, target_id: b.targetId })
    .onConflict((oc) => oc.columns(['user_id', 'target_type', 'target_id']).doNothing())
    .returning('id')
    .executeTakeFirst();
  return { created: inserted !== undefined, item: (await bookmarkOf(me, b))! };
}

async function bookmarkOf(me: string, b: BookmarkBody): Promise<BookmarkItem | undefined> {
  const { items } = await listBookmarks(me, { limit: 1 }, b.targetId);
  return items[0];
}

/** DELETE /v1/bookmarks */
export async function removeBookmark(me: string, b: BookmarkBody): Promise<void> {
  const res = await db
    .deleteFrom('bookmarks')
    .where('user_id', '=', me)
    .where('target_type', '=', b.targetType)
    .where('target_id', '=', b.targetId)
    .executeTakeFirst();
  if (Number(res.numDeletedRows) === 0) throw AppError.notFound('Not in your saved items.');
}

/** GET /v1/bookmarks: newest first; items that are no longer published are left out. */
export async function listBookmarks(me: string, q: BookmarksQuery, only?: string) {
  const c = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : undefined;
  const found = await db
    .selectFrom('bookmarks as b')
    .innerJoin('legal_updates as u', 'u.id', 'b.target_id')
    .select(['b.id', 'b.target_id', 'u.title', 'b.created_at'])
    .select(sql<string>`b.created_at::text`.as('created_text'))
    .where('b.user_id', '=', me)
    .where('b.target_type', '=', 'legal_update')
    .where('u.status', '=', 'published')
    .$if(only !== undefined, (qb) => qb.where('b.target_id', '=', only!))
    .$if(c !== undefined, (qb) =>
      qb.where(sql<boolean>`(b.created_at, b.id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('b.created_at', 'desc')
    .orderBy('b.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = found.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: page.map((r) => ({
      targetType: 'legal_update' as const,
      targetId: r.target_id,
      title: r.title,
      savedAt: iso(r.created_at)!,
    })),
    nextCursor: found.length > q.limit && last ? encodeCursor([last.created_text, last.id]) : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Admin: blogs by any admin (their own; super all), news by moderator + super
// ---------------------------------------------------------------------------------------------

const audit = (trx: Executor, actor: Actor, action: string, id: string, meta = {}) =>
  insertAudit(trx, {
    actorType: 'admin',
    actorId: actor.adminId,
    action,
    targetType: 'legal_update',
    targetId: id,
    ip: actor.ip,
    meta,
  });

async function assertPdf(trx: Executor, fileId: string | null | undefined) {
  if (!fileId) return;
  const f = await filesRepo.findLiveFile(trx, fileId);
  if (!f || f.purpose !== 'legal_update' || f.upload_status !== 'uploaded') {
    throw AppError.businessRule(
      'FILE_NOT_READY',
      'Upload the PDF first (admin upload, then complete).',
    );
  }
}

async function assertCover(trx: Executor, fileId: string | null | undefined) {
  if (!fileId) return;
  const f = await filesRepo.findLiveFile(trx, fileId);
  if (!f || f.purpose !== 'blog_cover' || f.upload_status !== 'uploaded') {
    throw AppError.businessRule(
      'FILE_NOT_READY',
      'Upload the cover image first (admin upload with purpose blog_cover, then complete).',
    );
  }
}

const isSuper = (a: Actor) => a.roles.includes('super');
const isModerator = (a: Actor) => isSuper(a) || a.roles.includes('moderator');

/**
 * Module 20d: a blog (editorial) is its author's; super sees and changes all of them; anyone
 * else's → 404. News is reviewed by moderator + super only (a verifier → 403).
 */
function assertAccess(r: { source_type: string; created_by: string | null }, a: Actor) {
  if (r.source_type === 'news') {
    if (!isModerator(a)) {
      throw AppError.forbidden('Only moderators can manage imported news.');
    }
  } else if (!isSuper(a) && r.created_by !== a.adminId) {
    throw notFound();
  }
}

export async function adminList(q: AdminUpdatesQuery, actor: Actor) {
  const c = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : undefined;
  const found = await rows(db)
    .$if(!isSuper(actor), (qb) =>
      qb.where((eb) =>
        eb.or([
          eb.and([eb('u.source_type', '=', 'editorial'), eb('u.created_by', '=', actor.adminId)]),
          ...(isModerator(actor) ? [eb('u.source_type', '=', 'news')] : []),
        ]),
      ),
    )
    .$if(q.sourceType !== undefined, (qb) => qb.where('u.source_type', '=', q.sourceType!))
    .$if(q.status !== undefined, (qb) => qb.where('u.status', '=', q.status!))
    .$if(c !== undefined, (qb) =>
      qb.where(sql<boolean>`(u.created_at, u.id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('u.created_at', 'desc')
    .orderBy('u.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = found.slice(0, q.limit);
  const last = page.at(-1);
  const covers = await coversOf(page);
  return {
    items: page.map((r) => toAdmin(r, covers)),
    nextCursor: found.length > q.limit && last ? encodeCursor([last.created_text, last.id]) : null,
  };
}

/** With an actor (GET /v1/admin/updates/:id): only what they may see (assertAccess). */
export async function adminGet(id: string, actor?: Actor): Promise<AdminUpdate> {
  const r = await rows(db).where('u.id', '=', id).executeTakeFirst();
  if (!r) throw notFound();
  if (actor) assertAccess(r, actor);
  return toAdmin(r, await coversOf([r]));
}

/** POST /v1/admin/updates: a draft. */
export async function createUpdate(b: CreateUpdateBody, actor: Actor): Promise<AdminUpdate> {
  const id = await db.transaction().execute(async (trx) => {
    await assertPdf(trx, b.fileId);
    await assertCover(trx, b.coverFileId);
    const row = await trx
      .insertInto('legal_updates')
      .values({
        title: b.title,
        category: b.category,
        source: b.source,
        excerpt: b.excerpt,
        body_md: b.bodyMd,
        court: b.court ?? null,
        source_url: b.sourceUrl ?? null,
        file_id: b.fileId ?? null,
        cover_file_id: b.coverFileId ?? null,
        meta_title: b.metaTitle ?? null,
        meta_description: b.metaDescription ?? null,
        canonical_url: b.canonicalUrl ?? null,
        meta_links: JSON.stringify(b.metaLinks ?? []),
        read_mins: readMins(b.bodyMd),
        status: 'draft',
        created_by: actor.adminId,
        updated_by: actor.adminId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await audit(trx, actor, 'legal_update.create', row.id, { version: 1 });
    return row.id;
  });
  return adminGet(id);
}

async function lock(trx: Executor, id: string) {
  const r = await trx
    .selectFrom('legal_updates')
    .selectAll()
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  if (!r) throw notFound();
  return r;
}

/** PATCH /v1/admin/updates/:id: a new version; the old content goes to library_revisions. */
export async function editUpdate(id: string, b: UpdateUpdateBody, actor: Actor) {
  await db.transaction().execute(async (trx) => {
    const r = await lock(trx, id);
    assertAccess(r, actor);
    // Module 20d: imported news is never edited (archive, unpublish or delete it instead).
    if (r.source_type === 'news') {
      throw AppError.businessRule(
        'NEWS_FIELD_READ_ONLY',
        "Imported news can't be edited. Archive or delete it instead.",
        {
          fields: Object.keys(b).filter(
            (k) => k !== 'version' && b[k as keyof UpdateUpdateBody] !== undefined,
          ),
        },
      );
    }
    if (r.version !== b.version) {
      throw AppError.conflict(
        'VERSION_CONFLICT',
        'Someone saved this update meanwhile. Reload it.',
        {
          version: r.version,
        },
      );
    }
    await assertPdf(trx, b.fileId);
    await assertCover(trx, b.coverFileId);
    const set = {
      title: b.title,
      category: b.category,
      source: b.source,
      excerpt: b.excerpt,
      body_md: b.bodyMd,
      court: b.court,
      source_url: b.sourceUrl,
      file_id: b.fileId,
      cover_file_id: b.coverFileId,
      meta_title: b.metaTitle,
      meta_description: b.metaDescription,
      canonical_url: b.canonicalUrl,
      meta_links: b.metaLinks === undefined ? undefined : JSON.stringify(b.metaLinks),
    };
    const changed = Object.entries(set).filter(([k, v]) => {
      if (v === undefined) return false;
      const before = (r as Record<string, unknown>)[k];
      if (k !== 'meta_links') return before !== v;
      // jsonb reorders keys: compare in the same shape.
      const old = ((before ?? []) as { label: string; url: string }[]).map((l) => ({
        label: l.label,
        url: l.url,
      }));
      return JSON.stringify(old) !== v;
    });
    if (changed.length === 0) return;
    const { id: _id, created_at: _c, ...snapshot } = r;
    await trx
      .insertInto('library_revisions')
      .values({
        target_type: 'legal_update',
        target_id: id,
        version: r.version,
        snapshot: JSON.stringify(snapshot),
        admin_id: actor.adminId,
      })
      .execute();
    await trx
      .updateTable('legal_updates')
      .set({
        ...Object.fromEntries(changed),
        ...(b.bodyMd !== undefined && { read_mins: readMins(b.bodyMd) }),
        version: r.version + 1,
        updated_by: actor.adminId,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    if (b.fileId !== undefined && r.file_id && r.file_id !== b.fileId) {
      await releaseFile(trx, r.file_id);
    }
    if (b.coverFileId !== undefined && r.cover_file_id && r.cover_file_id !== b.coverFileId) {
      await releaseFile(trx, r.cover_file_id);
    }
    await audit(trx, actor, 'legal_update.edit', id, {
      version: r.version + 1,
      fields: changed.map(([k]) => k),
    });
  });
  return adminGet(id);
}

export async function listRevisions(id: string, actor: Actor) {
  await adminGet(id, actor);
  const found = await db
    .selectFrom('library_revisions')
    .selectAll()
    .where('target_type', '=', 'legal_update')
    .where('target_id', '=', id)
    .orderBy('version', 'desc')
    .limit(50)
    .execute();
  return found.map((r) => ({
    version: r.version,
    snapshot: r.snapshot as Record<string, unknown>,
    adminId: r.admin_id,
    createdAt: iso(r.created_at)!,
  }));
}

/** POST …/publish: visible to everyone; users who turned the push on get it (once a day). */
export async function publishUpdate(id: string, b: PublishBody, actor: Actor) {
  const send = await db.transaction().execute(async (trx) => {
    const r = await lock(trx, id);
    assertAccess(r, actor);
    if (r.source_type === 'news') {
      throw AppError.businessRule(
        'NEWS_USE_APPROVE',
        'Imported news is published with approve, not publish.',
      );
    }
    if (r.status === 'published') {
      throw AppError.conflict('UPDATE_STATE_CONFLICT', 'This update is already published.');
    }
    await trx
      .updateTable('legal_updates')
      .set({
        status: 'published',
        published_at: r.published_at ?? new Date(),
        notify: b.notify,
        updated_by: actor.adminId,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    await audit(trx, actor, 'legal_update.publish', id, {
      version: r.version,
      originalContent: true,
      notify: b.notify,
    });
    return b.notify && r.notified_at === null;
  });
  if (send) {
    await sendUpdatePush(id).catch((err: unknown) =>
      logger.error({ err, updateId: id }, 'update push failed'),
    );
  }
  return adminGet(id);
}

/** POST …/archive (hidden in the app) and …/unpublish (back to draft). */
export async function setStatus(id: string, to: 'archived' | 'draft', actor: Actor) {
  await db.transaction().execute(async (trx) => {
    const r = await lock(trx, id);
    assertAccess(r, actor);
    // Unpublished news goes back to the review queue, not to draft.
    const next = r.source_type === 'news' && to === 'draft' ? 'pending' : to;
    if (r.status === next) return;
    if (r.source_type === 'news' && r.status !== 'published' && r.status !== 'archived') {
      throw AppError.conflict('UPDATE_STATE_CONFLICT', 'Approve or reject this news item first.', {
        status: r.status,
      });
    }
    await trx
      .updateTable('legal_updates')
      .set({ status: next, updated_by: actor.adminId, updated_at: new Date() })
      .where('id', '=', id)
      .execute();
    await audit(
      trx,
      actor,
      to === 'archived' ? 'legal_update.archive' : 'legal_update.unpublish',
      id,
    );
  });
  return adminGet(id);
}

/** DELETE …/:id: drafts and archived ones only (archive first); bookmarks and PDF go too. */
export async function deleteUpdate(id: string, actor: Actor): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const r = await lock(trx, id);
    assertAccess(r, actor);
    if (r.status === 'published') {
      throw AppError.conflict(
        'UPDATE_STATE_CONFLICT',
        'Archive a published update before deleting it.',
      );
    }
    await trx
      .deleteFrom('bookmarks')
      .where('target_type', '=', 'legal_update')
      .where('target_id', '=', id)
      .execute();
    await trx
      .deleteFrom('library_revisions')
      .where('target_type', '=', 'legal_update')
      .where('target_id', '=', id)
      .execute();
    await trx.deleteFrom('legal_updates').where('id', '=', id).execute();
    if (r.file_id) await releaseFile(trx, r.file_id);
    if (r.cover_file_id) await releaseFile(trx, r.cover_file_id);
    await audit(trx, actor, 'legal_update.delete', id, { title: r.title });
  });
}

// --- News review (Module 20c): pending → published / rejected ---------------------------------

type Review = { to: 'published' | 'rejected'; category?: string; reason?: string };

/** One item, inside the caller's transaction. null = done; else why it was skipped. */
async function reviewOne(
  trx: Executor,
  id: string,
  review: Review,
  actor: Actor,
): Promise<'not_found' | 'not_pending' | null> {
  const r = await trx
    .selectFrom('legal_updates')
    .select(['id', 'status', 'source_type', 'category'])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  if (!r || r.source_type !== 'news') return 'not_found';
  if (r.status !== 'pending') return 'not_pending';
  const now = new Date();
  await trx
    .updateTable('legal_updates')
    .set({
      status: review.to,
      ...(review.category !== undefined && { category: review.category }),
      reject_reason: review.to === 'rejected' ? (review.reason ?? null) : null,
      reviewed_by: actor.adminId,
      reviewed_at: now,
      updated_by: actor.adminId,
      updated_at: now,
    })
    .where('id', '=', id)
    .execute();
  await audit(
    trx,
    actor,
    review.to === 'published' ? 'legal_news.approve' : 'legal_news.reject',
    id,
    {
      ...(review.category !== undefined &&
        review.category !== r.category && { category: review.category }),
      ...(review.reason && { reason: review.reason }),
    },
  );
  return null;
}

/** POST /v1/admin/updates/:id/approve|reject. News never sends the update push. */
export async function reviewNews(id: string, review: Review, actor: Actor): Promise<AdminUpdate> {
  const skipped = await db.transaction().execute((trx) => reviewOne(trx, id, review, actor));
  if (skipped === 'not_found') throw notFound();
  if (skipped === 'not_pending') {
    throw AppError.conflict('UPDATE_STATE_CONFLICT', 'This news item is not waiting for review.');
  }
  return adminGet(id);
}

/** POST /v1/admin/updates/approve-bulk|reject-bulk: each item on its own; others are skipped. */
export async function reviewNewsBulk(
  ids: string[],
  review: Review,
  actor: Actor,
): Promise<BulkResult> {
  const out: BulkResult = { done: [], skipped: [] };
  await db.transaction().execute(async (trx) => {
    for (const id of ids) {
      const skipped = await reviewOne(trx, id, review, actor);
      if (skipped) out.skipped.push({ id, reason: skipped });
      else out.done.push(id);
    }
  });
  return out;
}

// --- Purge (job purge.legal_news, daily) ---------------------------------------------------------

const purgeableNews = (ex: Executor) =>
  ex
    .selectFrom('legal_updates')
    .where('source_type', '=', 'news')
    .where((eb) =>
      eb.or([
        eb.and([
          eb('status', '=', 'rejected'),
          eb(
            'reviewed_at',
            '<',
            sql<Date>`now() - make_interval(days => ${LEGAL_NEWS.rejectedKeepDays})`,
          ),
        ]),
        eb.and([
          eb('status', '=', 'pending'),
          eb(
            'imported_at',
            '<',
            sql<Date>`now() - make_interval(days => ${LEGAL_NEWS.pendingKeepDays})`,
          ),
        ]),
      ]),
    );

export async function countNewsToPurge() {
  const rows = await purgeableNews(db)
    .select(['status', sql<string>`count(*)`.as('n')])
    .groupBy('status')
    .execute();
  const n = (st: string) => Number(rows.find((r) => r.status === st)?.n ?? 0);
  return { wouldDeleteRejected: n('rejected'), wouldDeletePending: n('pending') };
}

export async function purgeNews() {
  return db.transaction().execute(async (trx) => {
    const ids = (await purgeableNews(trx).select(['id', 'status']).execute()) as {
      id: string;
      status: string;
    }[];
    if (ids.length === 0) return { deletedRejected: 0, deletedPending: 0 };
    const all = ids.map((r) => r.id);
    await trx
      .deleteFrom('bookmarks')
      .where('target_type', '=', 'legal_update')
      .where('target_id', 'in', all)
      .execute();
    await trx.deleteFrom('legal_updates').where('id', 'in', all).execute();
    return {
      deletedRejected: ids.filter((r) => r.status === 'rejected').length,
      deletedPending: ids.filter((r) => r.status === 'pending').length,
    };
  });
}

// --- Admin PDF upload ---------------------------------------------------------------------------

/** POST /v1/admin/files/uploads: a ticket for a PDF or a blog cover, no app owner, no quota. */
export async function createAdminUpload(b: AdminUploadBody, actor: Actor) {
  storage.requireStorage();
  await storage.checkCapacity(b.sizeBytes);
  const id = uuidv7();
  // `{purpose}/{uuid}/{uuid}` like every stored file (storagePath refuses anything else): the
  // uploading admin's id in the owner slot. (Was `{purpose}/admin/{id}`, which storage refused.)
  const key = `${b.purpose}/${actor.adminId}/${id}`;
  const encryption = storage.encryptionFor('main');
  const put = storage.uploadTarget({
    id,
    bucket: 'main',
    key,
    mime: b.mime,
    sizeBytes: b.sizeBytes,
    sha256: b.sha256,
    encrypted: encryption.encrypted,
    keyVersion: encryption.keyVersion,
  });
  await filesRepo.insertFile(db, {
    id,
    ownerId: null,
    bucket: 'main',
    key,
    mime: b.mime,
    sizeBytes: b.sizeBytes,
    sha256: b.sha256,
    purpose: b.purpose,
    durationSec: null,
    encrypted: encryption.encrypted,
    keyVersion: encryption.keyVersion,
  });
  await insertAudit(db, {
    actorType: 'admin',
    actorId: actor.adminId,
    action: 'file.admin_upload',
    targetType: 'file',
    targetId: id,
    ip: actor.ip,
    meta: { purpose: b.purpose, sizeBytes: b.sizeBytes },
  });
  return {
    fileId: id,
    uploadUrl: put.url,
    method: 'PUT' as const,
    headers: put.headers,
    expiresAt: put.expiresAt.toISOString(),
  };
}

/** POST /v1/admin/files/:id/complete */
export async function completeAdminUpload(id: string) {
  const f = await filesRepo.findLiveFile(db, id);
  if (!f || f.owner_id !== null || (f.purpose !== 'legal_update' && f.purpose !== 'blog_cover'))
    throw AppError.notFound('File not found.');
  if (f.upload_status !== 'uploaded') {
    const size = await storage.storedSize(storage.toStoredFile(f));
    if (size === null) {
      throw AppError.conflict('UPLOAD_NOT_FOUND', "We haven't received the file yet.");
    }
    if (size !== Number(f.size_bytes)) {
      await filesRepo.softDelete(db, f.id);
      throw AppError.businessRule(
        'UPLOAD_MISMATCH',
        "The uploaded file doesn't match. Start again.",
      );
    }
    await filesRepo.markUploaded(db, f.id);
  }
  return { id: f.id, sizeBytes: Number(f.size_bytes), sha256: f.sha256 };
}

// ---------------------------------------------------------------------------------------------
// Push `updates.new`: OFF until the user turns it on; at most one a day (India date) per user
// ---------------------------------------------------------------------------------------------

export async function sendUpdatePush(id: string): Promise<{ sent: number }> {
  const since = istMidnight(todayIst());
  const users = await db
    .selectFrom('notification_prefs as p')
    .innerJoin('users as u', 'u.id', 'p.user_id')
    .select('u.id')
    .where('p.type', '=', 'updates.new')
    .where('p.push', '=', true)
    .where('u.status', '=', 'active')
    .where('u.deleted_at', 'is', null)
    .where(
      sql<boolean>`not exists (select 1 from notifications n
        where n.user_id = u.id and n.type = 'updates.new' and n.created_at >= ${since})`,
    )
    .execute();
  let sent = 0;
  for (const u of users) {
    const out = await notify('updates.new', {
      recipients: [u.id],
      data: { updateId: id },
      dedupeKey: `updates.new:${id}`,
    });
    sent += out.filter((o) => o.created).length;
  }
  await db
    .updateTable('legal_updates')
    .set({ notified_at: new Date() })
    .where('id', '=', id)
    .execute();
  return { sent };
}
