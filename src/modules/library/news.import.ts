import { sql } from 'kysely';
import { env } from '../../config/env.js';
import { LEGAL_NEWS, type NewsCategory, type NewsSearch } from '../../config/legal-news.js';
import { db } from '../../db/kysely.js';
import { todayIst } from '../../lib/istDate.js';
import { logger } from '../../lib/logger.js';
import { legalNewsProvider } from '../../lib/providers/legal-news.js';
import {
  NewsRateLimitedError,
  type LegalNewsProvider,
  type NewsItem,
} from '../../lib/providers/legal-news.types.js';

/**
 * Module 20c: news import into legal_updates, published at once (LEGAL_NEWS_AUTO_PUBLISH, default
 * true) or `pending` for a moderator (plans/20c-legal-news.md). Only metadata
 * is stored (never article text: a DB CHECK enforces it). Every request to the provider first
 * reserves one credit in `legal_news_credit_days` for the India date; once the cap is reached
 * nothing is requested until the next India day.
 */

// ---------------------------------------------------------------------------------------------
// Daily credit counter (job, dry run and retries all count)
// ---------------------------------------------------------------------------------------------

export function dailyCreditCap(): number {
  return Math.max(0, Math.min(env.LEGAL_NEWS_DAILY_CREDIT_CAP, LEGAL_NEWS.hardCapMax));
}

/** Reserves one credit for today (India date). false = the cap is reached: make no request. */
export async function reserveCredit(now = Date.now()): Promise<boolean> {
  const cap = dailyCreditCap();
  if (cap <= 0) return false;
  const day = todayIst(now);
  const row = await sql<{ credits_used: number }>`
    insert into legal_news_credit_days (day, credits_used) values (${day}::date, 1)
    on conflict (day) do update
      set credits_used = legal_news_credit_days.credits_used + 1, updated_at = now()
      where legal_news_credit_days.credits_used < ${cap}
    returning credits_used`.execute(db);
  return row.rows.length > 0;
}

export async function creditsUsedToday(now = Date.now()): Promise<number> {
  const row = await db
    .selectFrom('legal_news_credit_days')
    .select('credits_used')
    .where('day', '=', todayIst(now))
    .executeTakeFirst();
  return row?.credits_used ?? 0;
}

// ---------------------------------------------------------------------------------------------
// Cleaning
// ---------------------------------------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  '#39': "'",
};

/** Plain text: no tags, no control characters, single spaces. */
export function cleanText(v: string): string {
  return (
    v
      .replace(/<[^>]*>/g, ' ')
      .replace(/&(#39|amp|lt|gt|quot|apos|nbsp);/g, (_, e: string) => ENTITIES[e] ?? ' ')
      // eslint-disable-next-line no-control-regex -- strips control characters on purpose
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/** At most `max` characters, cut at a word boundary with "…". */
export function cutText(v: string, max: number): string {
  if (v.length <= max) return v;
  const head = v.slice(0, max - 1);
  const space = head.lastIndexOf(' ');
  return `${(space > max / 2 ? head.slice(0, space) : head).replace(/[\s,.;:–-]+$/, '')}…`;
}

const TRACKING = /^(utm_.*|fbclid|gclid|amp|ref|ref_src|mc_cid|mc_eid|igshid)$/i;

/** Same article, same key: https, lower-case host without www., no fragment / tracking params. */
export function normaliseUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const params = [...u.searchParams.entries()]
    .filter(([k]) => !TRACKING.test(k))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const query = params.length ? `?${new URLSearchParams(params).toString()}` : '';
  const path = u.pathname.replace(/\/+$/, '') || '';
  return `https://${host}${u.port ? `:${u.port}` : ''}${path}${query}`;
}

export function guessCategory(title: string, search: NewsSearch): NewsCategory {
  if (/supreme court/i.test(title)) return 'supreme_court';
  if (/high court/i.test(title)) return 'high_courts';
  if (/\bamend(ment|ed|s)?\b|\bbill\b/i.test(title)) return 'amendments';
  return search.category;
}

function parseDate(v: string | null): Date {
  if (!v) return new Date();
  const withZone = /[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : `${v.replace(' ', 'T')}Z`;
  const d = new Date(withZone);
  return Number.isNaN(d.getTime()) || d.getTime() > Date.now() + 3600_000 ? new Date() : d;
}

export type SkipReason =
  'duplicate_flag' | 'not_https' | 'bad_url' | 'language' | 'blocked_domain' | 'too_old';

/** The row to insert, or why the item is skipped. */
export function prepareItem(
  item: NewsItem,
  search: NewsSearch,
): { row: NewsRow } | { skip: SkipReason } {
  if (item.duplicate) return { skip: 'duplicate_flag' };
  if (!/^https:\/\//i.test(item.url)) return { skip: 'not_https' };
  const urlNormalised = normaliseUrl(item.url);
  if (!urlNormalised) return { skip: 'bad_url' };
  if (item.language && !/^(en|english)$/i.test(item.language)) return { skip: 'language' };
  const host = new URL(urlNormalised).hostname;
  if (LEGAL_NEWS.blockedDomains.some((d) => host === d || host.endsWith(`.${d}`))) {
    return { skip: 'blocked_domain' };
  }
  const title = cutText(cleanText(item.title), LEGAL_NEWS.titleMax);
  const description = item.description
    ? cutText(cleanText(item.description), LEGAL_NEWS.descriptionMax)
    : null;
  const imageUrl = item.imageUrl && /^https:\/\//i.test(item.imageUrl) ? item.imageUrl : null;
  const publishedAt = parseDate(item.publishedAt);
  if (publishedAt.getTime() < Date.now() - LEGAL_NEWS.maxAgeHours * 3600_000) {
    return { skip: 'too_old' };
  }
  return {
    row: {
      providerId: item.providerId,
      title,
      excerpt: description || null,
      publisher: cutText(cleanText(item.publisher ?? host), 120) || host,
      publishedAt,
      url: item.url.trim(),
      urlNormalised,
      imageUrl,
      category: guessCategory(title, search),
      matchedSearch: search.key,
    },
  };
}

export interface NewsRow {
  providerId: string;
  title: string;
  excerpt: string | null;
  publisher: string;
  publishedAt: Date;
  url: string;
  urlNormalised: string;
  imageUrl: string | null;
  category: NewsCategory;
  matchedSearch: string;
}

let autoPublishOverride: boolean | null = null;
/** Tests only: null = use LEGAL_NEWS_AUTO_PUBLISH. */
export function setNewsAutoPublishForTests(v: boolean | null): void {
  autoPublishOverride = v;
}
const autoPublish = () => autoPublishOverride ?? env.LEGAL_NEWS_AUTO_PUBLISH;

/** Inserts published (or pending); an article already there (same provider id or link) is left alone. */
async function insertPending(provider: string, r: NewsRow): Promise<boolean> {
  const out = await db
    .insertInto('legal_updates')
    .values({
      source_type: 'news',
      status: autoPublish() ? 'published' : 'pending',
      provider,
      provider_article_id: r.providerId,
      title: r.title,
      excerpt: r.excerpt,
      source: r.publisher,
      published_at: r.publishedAt,
      source_url: r.url,
      url_normalised: r.urlNormalised,
      image_url: r.imageUrl,
      category: r.category,
      matched_search: r.matchedSearch,
      imported_at: new Date(),
      body_md: null,
      read_mins: null,
    })
    .onConflict((oc) => oc.doNothing())
    .returning('id')
    .executeTakeFirst();
  return out !== undefined;
}

// ---------------------------------------------------------------------------------------------
// One search (one credit) and the whole run
// ---------------------------------------------------------------------------------------------

export type SearchOutcome =
  | { status: 'ok'; items: NewsItem[]; totalResults: number | null; credits: number }
  | { status: 'cap_reached'; credits: number }
  | { status: 'rate_limited'; credits: number }
  | { status: 'failed'; credits: number; error: string };

/** One search with at most one retry on a server / network error. Each attempt costs a credit. */
export async function runSearch(provider: LegalNewsProvider, q: string): Promise<SearchOutcome> {
  let credits = 0;
  let lastError = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!(await reserveCredit())) {
      logger.warn(
        { cap: dailyCreditCap() },
        'legal news: daily credit cap reached, no more requests until the next India day',
      );
      return { status: 'cap_reached', credits };
    }
    credits += 1;
    try {
      const res = await provider.search(q);
      return { status: 'ok', items: res.items, totalResults: res.totalResults, credits };
    } catch (err) {
      if (err instanceof NewsRateLimitedError) return { status: 'rate_limited', credits };
      const status = (err as { status?: number }).status;
      lastError =
        (err as Error).name === 'NewsProviderError' ? (err as Error).message : 'request failed';
      // Retry only what may pass a second time: network errors and 5xx.
      if (status !== undefined && status < 500) break;
    }
  }
  return { status: 'failed', credits, error: lastError };
}

export interface ImportReport {
  provider: string;
  creditsUsed: number;
  creditsToday: number;
  cap: number;
  fetched: number;
  inserted: number;
  duplicates: number;
  skipped: number;
  failedSearches: number;
  rateLimited: boolean;
  capReached: boolean;
  bySearch: Record<string, { fetched: number; inserted: number; status: string }>;
}

/** Job `legal_news.import`. */
export async function runNewsImport(
  provider: LegalNewsProvider = legalNewsProvider(),
): Promise<ImportReport> {
  const report: ImportReport = {
    provider: provider.name,
    creditsUsed: 0,
    creditsToday: 0,
    cap: dailyCreditCap(),
    fetched: 0,
    inserted: 0,
    duplicates: 0,
    skipped: 0,
    failedSearches: 0,
    rateLimited: false,
    capReached: false,
    bySearch: {},
  };
  if (provider.name !== 'none') {
    for (const search of LEGAL_NEWS.searches) {
      const out = await runSearch(provider, search.q);
      report.creditsUsed += out.credits;
      const entry = { fetched: 0, inserted: 0, status: out.status as string };
      report.bySearch[search.key] = entry;
      if (out.status === 'cap_reached') {
        report.capReached = true;
        break;
      }
      if (out.status === 'rate_limited') {
        report.rateLimited = true;
        break;
      }
      if (out.status === 'failed') {
        report.failedSearches += 1;
        continue;
      }
      entry.fetched = out.items.length;
      report.fetched += out.items.length;
      for (const item of out.items) {
        const p = prepareItem(item, search);
        if ('skip' in p) {
          report.skipped += 1;
          continue;
        }
        if (await insertPending(provider.name, p.row)) {
          entry.inserted += 1;
          report.inserted += 1;
        } else {
          report.duplicates += 1;
        }
      }
    }
  }
  report.creditsToday = await creditsUsedToday();
  logger.info(
    {
      creditsUsed: report.creditsUsed,
      creditsToday: report.creditsToday,
      cap: report.cap,
      inserted: report.inserted,
      duplicates: report.duplicates,
      skipped: report.skipped,
    },
    'legal news import finished',
  );
  return report;
}

/** For the dry run: is this article already stored? (Nothing is written.) */
export async function alreadyStored(provider: string, row: NewsRow): Promise<boolean> {
  const hit = await db
    .selectFrom('legal_updates')
    .select('id')
    .where((eb) =>
      eb.or([
        eb.and([eb('provider', '=', provider), eb('provider_article_id', '=', row.providerId)]),
        eb.and([eb('source_type', '=', 'news'), eb('url_normalised', '=', row.urlNormalised)]),
      ]),
    )
    .executeTakeFirst();
  return hit !== undefined;
}
