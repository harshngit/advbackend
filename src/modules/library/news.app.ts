import { sql } from 'kysely';
import { env } from '../../config/env.js';
import { GNEWS } from '../../config/legal-news-gnews.js';
import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { insertAudit } from '../audit/audit.repo.js';
import { showFullContent } from './news.gnews.js';

/**
 * The app's news screens (GET /v1/legal-news, /v1/legal-news/:id) and the admin's publisher
 * blocklist + takedown. Published news only (GNews and old NewsData items), never from a blocked
 * publisher. The article text is returned only while LEGAL_NEWS_SHOW_FULL_CONTENT=true and the
 * item has it (bodyAvailable); otherwise the description only. Always with the source credit.
 */

const notFound = () => AppError.notFound('News item not found.');
const isTime = (v: string | null) => v !== null && !Number.isNaN(Date.parse(v));
let showImagesOverride: boolean | null = null;
/** Tests only. */
export function setNewsImagesForTests(v: boolean | null): void {
  showImagesOverride = v;
}
const showImages = () => showImagesOverride ?? env.LEGAL_NEWS_SHOW_IMAGES;

/** SQL: this news row's publisher is not blocked. */
export const publisherNotBlocked = (alias: string) =>
  sql<boolean>`not exists (select 1 from legal_news_blocked_publishers bp
     where bp.host = ${sql.ref(`${alias}.source_host`)}
        or ${sql.ref(`${alias}.source_host`)} like '%.' || bp.host)`;

const base = () =>
  db
    .selectFrom('legal_updates as u')
    .where('u.source_type', '=', 'news')
    .where('u.status', '=', 'published')
    .where(publisherNotBlocked('u'))
    .select([
      'u.id',
      'u.title',
      'u.excerpt',
      'u.content_text',
      'u.body_available',
      'u.image_url',
      'u.source',
      'u.source_home_url',
      'u.source_country',
      'u.source_url',
      'u.published_at',
      'u.news_category',
      'u.category',
      'u.provider',
      'u.read_mins',
      sql<string>`u.published_at::text`.as('published_text'),
    ]);
type Row = Awaited<ReturnType<ReturnType<typeof base>['executeTakeFirstOrThrow']>>;

/** Old NewsData categories → the 4 GNews ones. */
function categoryOf(r: Row): string {
  if (r.news_category) return r.news_category;
  if (r.category === 'supreme_court' || r.category === 'high_courts') return 'court';
  if (r.category === 'amendments') return 'legislation';
  return 'policy';
}

function credit(r: Row) {
  return {
    sourceName: r.source,
    sourceUrl: r.source_home_url,
    originalUrl: r.source_url,
    publishedAt: r.published_at ? r.published_at.toISOString() : null,
    creditText: `Originally published by ${r.source}`,
  };
}

function card(r: Row) {
  return {
    id: r.id,
    title: r.title,
    summary: r.excerpt,
    imageUrl: showImages() ? r.image_url : null,
    sourceName: r.source,
    sourceUrl: r.source_home_url,
    originalUrl: r.source_url,
    publishedAt: r.published_at ? r.published_at.toISOString() : null,
    category: categoryOf(r),
    bodyAvailable: showFullContent() && r.body_available && r.content_text !== null,
    provider: r.provider,
    credit: credit(r),
    attribution: r.provider === 'gnews' ? GNEWS.attribution : null,
  };
}

export const NEWS_APP_CATEGORIES = [
  'court',
  'legislation',
  'profession',
  'sports',
  'politics',
  'policy',
] as const;
export interface ListNewsQuery {
  cursor?: string;
  limit: number;
  category?: (typeof NEWS_APP_CATEGORIES)[number];
}

/** GET /v1/legal-news: newest first. */
export async function listNews(q: ListNewsQuery) {
  const c = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : undefined;
  const found = await base()
    .where('u.published_at', 'is not', null)
    .$if(q.category !== undefined, (qb) =>
      qb.where(
        sql<boolean>`coalesce(u.news_category, case
          when u.category in ('supreme_court', 'high_courts') then 'court'
          when u.category = 'amendments' then 'legislation'
          else 'policy' end) = ${q.category!}`,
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
  const last = page.at(-1);
  return {
    items: page.map(card),
    nextCursor:
      found.length > q.limit && last ? encodeCursor([last.published_text, last.id]) : null,
  };
}

/** GET /v1/legal-news/:id */
export async function getNews(id: string) {
  const r = await base().where('u.id', '=', id).executeTakeFirst();
  if (!r) throw notFound();
  const c = card(r);
  return {
    ...c,
    content: c.bodyAvailable ? r.content_text : null,
    readMins: c.bodyAvailable ? r.read_mins : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Admin: publisher blocklist + takedown (moderator + super, audited)
// ---------------------------------------------------------------------------------------------

export interface Actor {
  adminId: string;
  ip: string | null;
}
const audit = (action: string, targetType: string, targetId: string, a: Actor, meta = {}) =>
  insertAudit(db, {
    actorType: 'admin',
    actorId: a.adminId,
    action,
    targetType,
    targetId,
    ip: a.ip,
    meta,
  });

/** "https://www.Example.com/x" or "www.example.com" → "example.com". */
export function normaliseHost(v: string): string | null {
  const raw = v.trim().toLowerCase();
  let host = raw;
  try {
    host = new URL(/^[a-z]+:\/\//.test(raw) ? raw : `https://${raw}`).hostname;
  } catch {
    return null;
  }
  host = host.replace(/^www\./, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) && host.length <= 253 ? host : null;
}

const hiddenCount = async (host: string) =>
  Number(
    (
      await db
        .selectFrom('legal_updates')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('source_type', '=', 'news')
        .where('status', '=', 'published')
        .where((eb) =>
          eb.or([eb('source_host', '=', host), eb('source_host', 'like', `%.${host}`)]),
        )
        .executeTakeFirstOrThrow()
    ).n,
  );

export async function listBlockedPublishers() {
  const rows = await db
    .selectFrom('legal_news_blocked_publishers')
    .select(['host', 'reason', 'created_at'])
    .orderBy('created_at', 'desc')
    .execute();
  return Promise.all(
    rows.map(async (r) => ({
      host: r.host,
      reason: r.reason,
      createdAt: r.created_at.toISOString(),
      hiddenItems: await hiddenCount(r.host),
    })),
  );
}

export async function blockPublisher(input: { host: string; reason?: string | null }, a: Actor) {
  const host = normaliseHost(input.host);
  if (!host) {
    throw AppError.validation([
      {
        location: 'body',
        path: 'host',
        message: 'Enter a site name like example.com.',
        code: 'invalid_string',
      },
    ]);
  }
  await db
    .insertInto('legal_news_blocked_publishers')
    .values({ host, reason: input.reason ?? null, created_by: a.adminId })
    .onConflict((oc) => oc.column('host').doUpdateSet({ reason: input.reason ?? null }))
    .execute();
  const hiddenItems = await hiddenCount(host);
  await audit('legal_news.publisher_block', 'news_publisher', host, a, { hiddenItems });
  return { host, reason: input.reason ?? null, hiddenItems };
}

export async function unblockPublisher(hostInput: string, a: Actor): Promise<void> {
  const host = normaliseHost(hostInput);
  const out = host
    ? await db
        .deleteFrom('legal_news_blocked_publishers')
        .where('host', '=', host)
        .executeTakeFirst()
    : null;
  if (!host || !out || Number(out.numDeletedRows) === 0) {
    throw AppError.notFound('This publisher is not blocked.');
  }
  await audit('legal_news.publisher_unblock', 'news_publisher', host, a);
}

/** One item off the app (e.g. "publisher request"); a later import never brings it back. */
export async function takedownNews(id: string, reason: string, a: Actor) {
  const out = await db
    .updateTable('legal_updates')
    .set({
      status: 'rejected',
      reject_reason: reason,
      reviewed_at: new Date(),
      reviewed_by: a.adminId,
      updated_at: new Date(),
    })
    .where('id', '=', id)
    .where('source_type', '=', 'news')
    .where('status', 'in', ['published', 'pending'])
    .returning(['id', 'status'])
    .executeTakeFirst();
  if (!out) {
    const exists = await db
      .selectFrom('legal_updates')
      .select('status')
      .where('id', '=', id)
      .where('source_type', '=', 'news')
      .executeTakeFirst();
    if (!exists) throw notFound();
    throw AppError.conflict('UPDATE_STATE_CONFLICT', 'This news item is already taken down.');
  }
  await audit('legal_news.takedown', 'legal_update', id, a, { reason });
  return { id, status: 'rejected' as const, reason };
}
