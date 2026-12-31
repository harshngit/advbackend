import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { env } from '../../config/env.js';
import {
  GNEWS,
  GNEWS_CATEGORY_WORDS,
  GNEWS_DEFAULT_FILTERS,
  type GnewsCategory,
  type GnewsFilters,
} from '../../config/legal-news-gnews.js';
import { db } from '../../db/kysely.js';
import { logger } from '../../lib/logger.js';
import {
  createGnewsProvider,
  GnewsQueryError,
  GnewsStopError,
  type GnewsArticle,
  type GnewsProvider,
  type GnewsResult,
  type GnewsStop,
} from '../../lib/providers/legal-news-gnews.js';
import { notifyAdmins } from '../notifications/admin-notify.js';
import { cleanText, cutText, normaliseUrl } from './news.import.js';

/**
 * GNews import (LEGAL_NEWS_PROVIDER=gnews). Every 2 h: each search in GNEWS.searches + one
 * top-headlines (nation) call, one at a time. Calls are counted per UTC day in
 * legal_news_request_days (cap GNEWS_DAILY_REQUEST_CAP). Articles pass our own "no weird news"
 * filter before they are saved; kept ones are published at once (LEGAL_NEWS_AUTO_PUBLISH), with
 * the article text when GNews sends it in full (stored always; LEGAL_NEWS_SHOW_FULL_CONTENT only
 * decides whether the app gets it). A moderator can take one down; a later import never brings it
 * back (same GNews id, same link or a very similar title = duplicate).
 */

// ---------------------------------------------------------------------------------------------
// Provider (the key is read from GNEWS_API_KEY_FILE; never logged)
// ---------------------------------------------------------------------------------------------

let current: GnewsProvider | null | undefined;
export function gnewsProvider(): GnewsProvider | null {
  if (current !== undefined) return current;
  current = null;
  if (env.LEGAL_NEWS_PROVIDER !== 'gnews') return current;
  if (!env.GNEWS_API_KEY_FILE) {
    logger.warn('LEGAL_NEWS_PROVIDER=gnews but GNEWS_API_KEY_FILE is not set: news import is off');
    return current;
  }
  try {
    const key = readFileSync(env.GNEWS_API_KEY_FILE, 'utf8').trim();
    if (key) current = createGnewsProvider({ apiKey: key });
    else logger.warn('GNEWS_API_KEY_FILE is empty: news import is off');
  } catch {
    logger.warn('GNEWS_API_KEY_FILE could not be read: news import is off');
  }
  return current;
}
/** Tests only. undefined = read the key file again on next use. */
export function setGnewsProviderForTests(p: GnewsProvider | null | undefined): void {
  current = p;
}

let showFullOverride: boolean | null = null;
/** Tests only: LEGAL_NEWS_SHOW_FULL_CONTENT without a restart. */
export function setShowFullContentForTests(v: boolean | null): void {
  showFullOverride = v;
}
export const showFullContent = () => showFullOverride ?? env.LEGAL_NEWS_SHOW_FULL_CONTENT;

let autoPublishOverride: boolean | null = null;
/** Tests only: null = LEGAL_NEWS_AUTO_PUBLISH. */
export function setGnewsAutoPublishForTests(v: boolean | null): void {
  autoPublishOverride = v;
}
const autoPublish = () => autoPublishOverride ?? env.LEGAL_NEWS_AUTO_PUBLISH;

// ---------------------------------------------------------------------------------------------
// Filter lists: keywords in legal_news_settings, blocked publishers in their own table
// ---------------------------------------------------------------------------------------------

const list = (v: unknown, fallback: readonly string[]): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [...fallback];

export async function blockedHosts(): Promise<string[]> {
  const rows = await db.selectFrom('legal_news_blocked_publishers').select('host').execute();
  return rows.map((r) => r.host);
}

export async function loadFilters(): Promise<GnewsFilters> {
  const [row, blocked] = await Promise.all([
    db
      .selectFrom('legal_news_settings')
      .select([
        'keywords',
        'politics_keywords',
        'sports_keywords',
        'blocked_words',
        'allowed_phrases',
        'trusted_publishers',
      ])
      .where('id', '=', 1)
      .executeTakeFirst(),
    blockedHosts(),
  ]);
  return {
    keywords: list(row?.keywords, GNEWS_DEFAULT_FILTERS.keywords),
    politicsKeywords: list(row?.politics_keywords, GNEWS_DEFAULT_FILTERS.politicsKeywords),
    sportsKeywords: list(row?.sports_keywords, GNEWS_DEFAULT_FILTERS.sportsKeywords),
    allowedPhrases: list(row?.allowed_phrases, GNEWS_DEFAULT_FILTERS.allowedPhrases),
    blockedWords: list(row?.blocked_words, GNEWS_DEFAULT_FILTERS.blockedWords),
    trustedPublishers: list(row?.trusted_publishers, GNEWS_DEFAULT_FILTERS.trustedPublishers),
    blockedPublishers: blocked,
  };
}

export type FilterLists = Omit<GnewsFilters, 'blockedPublishers'>;
export async function saveFilters(f: Partial<FilterLists>, adminId: string): Promise<GnewsFilters> {
  const j = (v: string[]) => JSON.stringify(v);
  await db
    .insertInto('legal_news_settings')
    .values({ id: 1 })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
  await db
    .updateTable('legal_news_settings')
    .set({
      ...(f.keywords && { keywords: j(f.keywords) }),
      ...(f.politicsKeywords && { politics_keywords: j(f.politicsKeywords) }),
      ...(f.sportsKeywords && { sports_keywords: j(f.sportsKeywords) }),
      ...(f.allowedPhrases && { allowed_phrases: j(f.allowedPhrases) }),
      ...(f.blockedWords && { blocked_words: j(f.blockedWords) }),
      ...(f.trustedPublishers && { trusted_publishers: j(f.trustedPublishers) }),
      updated_by: adminId,
      updated_at: new Date(),
    })
    .where('id', '=', 1)
    .execute();
  return loadFilters();
}

// ---------------------------------------------------------------------------------------------
// Calls per UTC day
// ---------------------------------------------------------------------------------------------

export const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
export const gnewsCap = () => Math.max(0, env.GNEWS_DAILY_REQUEST_CAP);

let capOverride: number | null = null;
/** Tests only: null = GNEWS_DAILY_REQUEST_CAP. */
export function setGnewsCapForTests(v: number | null): void {
  capOverride = v;
}
const cap = () => capOverride ?? gnewsCap();

/** Reserves one call for today (UTC). 'cap' / 'stopped' = make no call. */
export async function reserveRequest(): Promise<'ok' | 'cap' | 'stopped'> {
  const max = cap();
  const state = await todayState();
  if (state.stoppedAt) return 'stopped';
  if (max <= 0) return 'cap';
  const row = await sql<{ used: number }>`
    insert into legal_news_request_days (provider, day, used) values ('gnews', ${utcDay()}::date, 1)
    on conflict (provider, day) do update
      set used = legal_news_request_days.used + 1, updated_at = now()
      where legal_news_request_days.used < ${max} and legal_news_request_days.stopped_at is null
    returning used`.execute(db);
  if (row.rows.length > 0) return 'ok';
  return (await todayState()).stoppedAt ? 'stopped' : 'cap';
}

/** Retries the provider made beyond the reserved call (each one counts at GNews too). */
async function addCalls(n: number): Promise<void> {
  if (n <= 0) return;
  await sql`update legal_news_request_days set used = used + ${n}, updated_at = now()
             where provider = 'gnews' and day = ${utcDay()}::date`.execute(db);
}

export async function todayState() {
  const row = await db
    .selectFrom('legal_news_request_days')
    .select(['used', 'stopped_at', 'stop_reason'])
    .where('provider', '=', 'gnews')
    .where('day', '=', utcDay())
    .executeTakeFirst();
  return {
    used: row?.used ?? 0,
    stoppedAt: row?.stopped_at ?? null,
    stopReason: (row?.stop_reason ?? null) as GnewsStop | null,
  };
}

const STOP_EVENT = {
  quota: 'legal_news.quota',
  invalid_key: 'legal_news.invalid_key',
  verify_email: 'legal_news.verify_email',
} as const;

/** No more calls until 00:00 UTC; one admin alert per reason and day. */
async function stopForToday(reason: GnewsStop): Promise<void> {
  const day = utcDay();
  await sql`
    insert into legal_news_request_days (provider, day, used, stopped_at, stop_reason)
    values ('gnews', ${day}::date, 0, now(), ${reason})
    on conflict (provider, day) do update
      set stopped_at = coalesce(legal_news_request_days.stopped_at, now()),
          stop_reason = coalesce(legal_news_request_days.stop_reason, ${reason})`.execute(db);
  await notifyAdmins(STOP_EVENT[reason], { dedupeKey: `${STOP_EVENT[reason]}:${day}` });
}

// ---------------------------------------------------------------------------------------------
// The "no weird news" filter
// ---------------------------------------------------------------------------------------------

const escapeRe = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A word / phrase as a regex part: whole word, plus an optional plural (-s, -es, y → -ies). */
function wordRe(word: string): string {
  const base = escapeRe(word);
  const forms = /[^aeiou]y$/.test(word) ? `(?:${base}|${escapeRe(word.slice(0, -1))}ies)` : base;
  return `(^|[^a-z0-9])${forms}(?:e?s)?(?=[^a-z0-9]|$)`;
}

/** Whole-word / whole-phrase match with plurals, case-insensitive. First word found. */
export function hasWord(text: string, words: readonly string[]): string | null {
  for (const w of words) {
    const word = w.trim().toLowerCase();
    if (!word) continue;
    if (new RegExp(wordRe(word), 'i').test(text)) return word;
  }
  return null;
}

/** The text without the allow-phrases (e.g. "Ministry of Corporate Affairs"), for the blocklist. */
export function withoutPhrases(text: string, phrases: readonly string[]): string {
  let out = text;
  for (const p of phrases) {
    const phrase = p.trim().toLowerCase();
    if (phrase) out = out.replace(new RegExp(wordRe(phrase), 'gi'), '$1 ');
  }
  return out;
}

/** Host name without www., lower case; null when not a link. */
export function hostOf(u: string | null | undefined): string | null {
  if (!u) return null;
  try {
    return new URL(u).hostname.toLowerCase().replace(/^www\./, '') || null;
  } catch {
    return null;
  }
}
export const hostIn = (host: string | null, hosts: readonly string[]) =>
  host !== null && hosts.some((h) => host === h || host.endsWith(`.${h}`));

/** English text: almost all letters are Latin. */
export function looksEnglish(text: string): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length === 0) return false;
  const latin = letters.filter((c) => /[A-Za-z]/.test(c)).length;
  return latin / letters.length >= 0.9;
}

export function categoryOf(
  text: string,
  politics: readonly string[] = GNEWS_DEFAULT_FILTERS.politicsKeywords,
  sports: readonly string[] = GNEWS_DEFAULT_FILTERS.sportsKeywords,
  fromSportsFeed = false,
): GnewsCategory {
  for (const c of ['court', 'legislation', 'profession'] as const) {
    if (hasWord(text, GNEWS_CATEGORY_WORDS[c])) return c;
  }
  if (fromSportsFeed || hasWord(text, sports)) return 'sports';
  return hasWord(text, politics) ? 'politics' : 'policy';
}

/** The older 20c category, so /v1/updates keeps working. */
function legacyCategory(c: GnewsCategory, title: string): string {
  if (c === 'court') {
    if (/supreme court/i.test(title)) return 'supreme_court';
    if (/high court/i.test(title)) return 'high_courts';
    return 'legal_news';
  }
  return c === 'legislation' ? 'amendments' : 'legal_news';
}

/** GNews cut the text: it ends with "... [1234 chars]". */
export const TRUNCATED_RE = /\[\+?\s*\d[\d,]*\s*chars?\]\s*$/i;
export const isTruncated = (content: string | null) =>
  content !== null && TRUNCATED_RE.test(content.trim());

/** Plain text article body: no tags, scripts or control characters; paragraphs kept. */
export function cleanContent(v: string | null): string | null {
  if (!v) return null;
  const noScripts = v
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6])\s*>|<br\s*\/?>/gi, '\n')
    // Inline tags (<b>, <a>, …) go without a space, so "<b>x</b>." stays "x.".
    .replace(/<[^>]*>/g, '');
  const paragraphs = noScripts
    .split(/\n+/)
    .map((p) => cleanText(p))
    .filter(Boolean);
  const text = paragraphs.join('\n\n');
  return text ? cutText(text, GNEWS.contentMax) : null;
}

export type DropReason =
  | 'no_title'
  | 'no_source'
  | 'bad_url'
  | 'too_old'
  | 'not_english'
  | 'blocked_publisher'
  | 'blocked_word'
  | 'no_legal_keyword'
  | 'duplicate_id'
  | 'duplicate_url'
  | 'similar_title';

export interface KeptArticle {
  gnewsId: string | null;
  title: string;
  excerpt: string | null;
  content: string | null;
  publisher: string;
  sourceHomeUrl: string | null;
  sourceCountry: string | null;
  host: string;
  url: string;
  urlNormalised: string;
  imageUrl: string | null;
  publishedAt: Date;
  category: GnewsCategory;
}

const https = (u: string | null) => (u && /^https:\/\//i.test(u.trim()) ? u.trim() : null);

/** Checks one article against the filters (no database). */
export function judge(
  a: GnewsArticle,
  f: GnewsFilters,
  now = Date.now(),
  /** From the sports headlines call: sports news without needing a keyword. */
  fromSportsFeed = false,
): { keep: KeptArticle } | { drop: DropReason; title: string } {
  const title = cutText(cleanText(a.title ?? ''), GNEWS.titleMax);
  if (!title) return { drop: 'no_title', title: '' };
  const publisher = a.sourceName ? cleanText(a.sourceName) : '';
  if (!publisher) return { drop: 'no_source', title };
  const url = https(a.url);
  const urlNormalised = url ? normaliseUrl(url) : null;
  const host = hostOf(url);
  if (!url || !urlNormalised || !host) return { drop: 'bad_url', title };
  const published = a.publishedAt ? new Date(a.publishedAt) : null;
  if (!published || Number.isNaN(published.getTime())) return { drop: 'too_old', title };
  if (published.getTime() < now - GNEWS.maxAgeHours * 3600_000) return { drop: 'too_old', title };
  const description = a.description ? cleanText(a.description) : '';
  const text = `${title} ${description}`;
  if ((a.lang && !/^en/i.test(a.lang)) || !looksEnglish(text)) {
    return { drop: 'not_english', title };
  }
  if (hostIn(host, f.blockedPublishers) || hostIn(hostOf(a.sourceUrl), f.blockedPublishers)) {
    return { drop: 'blocked_publisher', title };
  }
  if (hasWord(withoutPhrases(text, f.allowedPhrases), f.blockedWords)) {
    return { drop: 'blocked_word', title };
  }
  if (
    !fromSportsFeed &&
    !hasWord(text, f.keywords) &&
    !hasWord(text, f.politicsKeywords) &&
    !hasWord(text, f.sportsKeywords)
  ) {
    return { drop: 'no_legal_keyword', title };
  }
  return {
    keep: {
      gnewsId: a.gnewsId ? a.gnewsId.slice(0, 200) : null,
      title,
      excerpt: description ? cutText(description, GNEWS.descriptionMax) : null,
      content: isTruncated(a.content) ? null : cleanContent(a.content),
      publisher: cutText(publisher, 120),
      sourceHomeUrl: https(a.sourceUrl),
      sourceCountry: a.sourceCountry ? cutText(cleanText(a.sourceCountry), 10) : null,
      host,
      url,
      urlNormalised,
      imageUrl: https(a.imageUrl),
      publishedAt: published.getTime() > now + 3600_000 ? new Date(now) : published,
      category: categoryOf(text, f.politicsKeywords, f.sportsKeywords, fromSportsFeed),
    },
  };
}

/** Trusted publishers first, so they win the duplicate checks. */
export function trustedFirst(items: GnewsArticle[], f: GnewsFilters): GnewsArticle[] {
  const t = (a: GnewsArticle) =>
    hostIn(hostOf(a.url), f.trustedPublishers) || hostIn(hostOf(a.sourceUrl), f.trustedPublishers);
  return [...items.filter(t), ...items.filter((a) => !t(a))];
}

/** Saves a kept article, or says which duplicate check stopped it. */
async function save(k: KeptArticle): Promise<'saved' | DropReason> {
  if (k.gnewsId) {
    const sameId = await db
      .selectFrom('legal_updates')
      .select('id')
      .where('gnews_id', '=', k.gnewsId)
      .executeTakeFirst();
    if (sameId) return 'duplicate_id';
  }
  const sameUrl = await db
    .selectFrom('legal_updates')
    .select('id')
    .where('source_type', '=', 'news')
    .where('url_normalised', '=', k.urlNormalised)
    .executeTakeFirst();
  if (sameUrl) return 'duplicate_url';
  const similar = await sql<{ id: string }>`
    select id from legal_updates
     where source_type = 'news' and title % ${k.title}
       and similarity(title, ${k.title}) > ${GNEWS.similarTitle}
     limit 1`.execute(db);
  if (similar.rows.length > 0) return 'similar_title';
  const out = await db
    .insertInto('legal_updates')
    .values({
      source_type: 'news',
      status: autoPublish() ? 'published' : 'pending',
      provider: 'gnews',
      provider_article_id: k.gnewsId,
      gnews_id: k.gnewsId,
      title: k.title,
      excerpt: k.excerpt,
      content_text: k.content,
      body_available: k.content !== null,
      source: k.publisher,
      source_home_url: k.sourceHomeUrl,
      source_country: k.sourceCountry,
      source_host: k.host,
      published_at: k.publishedAt,
      source_url: k.url,
      url_normalised: k.urlNormalised,
      image_url: k.imageUrl,
      category: legacyCategory(k.category, k.title),
      news_category: k.category,
      matched_search: null,
      imported_at: new Date(),
      body_md: null,
      read_mins: k.content ? Math.max(1, Math.round(k.content.split(/\s+/).length / 200)) : null,
    })
    .onConflict((oc) => oc.doNothing())
    .returning('id')
    .executeTakeFirst();
  return out ? 'saved' : 'duplicate_url';
}

// ---------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------

export interface GnewsReport {
  provider: 'gnews';
  from: string;
  callsUsed: number;
  callsToday: number;
  cap: number;
  fetched: number;
  kept: number;
  keptWithBody: number;
  keptWithoutBody: number;
  dropped: Partial<Record<DropReason, number>>;
  keptTitles: string[];
  droppedSamples: { title: string; reason: DropReason }[];
  /** The plan sent cut text (free plan): bodies are not saved. */
  truncatedContent: boolean;
  stopped: 'cap' | GnewsStop | null;
  failedQueries: { key: string; status: number; detail: string | null }[];
  byQuery: Record<string, { fetched: number; kept: number; status: string }>;
}

export async function runGnewsImport(
  provider: GnewsProvider | null = gnewsProvider(),
): Promise<GnewsReport> {
  const startedAt = new Date();
  await db
    .insertInto('legal_news_settings')
    .values({ id: 1 })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
  const settings = await db
    .selectFrom('legal_news_settings')
    .select('last_success_at')
    .where('id', '=', 1)
    .executeTakeFirst();
  const from =
    settings?.last_success_at ?? new Date(startedAt.getTime() - GNEWS.firstFromHours * 3600_000);
  const report: GnewsReport = {
    provider: 'gnews',
    from: from.toISOString(),
    callsUsed: 0,
    callsToday: 0,
    cap: cap(),
    fetched: 0,
    kept: 0,
    keptWithBody: 0,
    keptWithoutBody: 0,
    dropped: {},
    keptTitles: [],
    droppedSamples: [],
    truncatedContent: false,
    stopped: null,
    failedQueries: [],
    byQuery: {},
  };
  const drop = (reason: DropReason, title: string) => {
    report.dropped[reason] = (report.dropped[reason] ?? 0) + 1;
    if (report.droppedSamples.length < 30 && title) report.droppedSamples.push({ title, reason });
  };

  let anyOk = false;
  if (provider) {
    const filters = await loadFilters();
    const calls: { key: string; run: () => Promise<GnewsResult>; sports?: boolean }[] = [
      ...GNEWS.searches.map((s) => ({ key: s.key, run: () => provider.search(s.q, { from }) })),
      { key: 'top_headlines_nation', run: () => provider.topHeadlines('nation') },
      {
        key: 'top_headlines_sports',
        run: () => provider.topHeadlines('sports'),
        sports: true,
      },
    ];
    for (const c of calls) {
      const entry = { fetched: 0, kept: 0, status: 'ok' };
      report.byQuery[c.key] = entry;
      const r = await reserveRequest();
      if (r !== 'ok') {
        report.stopped = r === 'stopped' ? ((await todayState()).stopReason ?? 'quota') : 'cap';
        entry.status = report.stopped;
        break;
      }
      let res: GnewsResult;
      try {
        res = await c.run();
        report.callsUsed += res.calls;
        await addCalls(res.calls - 1);
      } catch (err) {
        const n = err instanceof GnewsStopError || err instanceof GnewsQueryError ? err.calls : 1;
        report.callsUsed += Math.max(1, n);
        await addCalls(n - 1);
        if (err instanceof GnewsStopError) {
          await stopForToday(err.reason);
          report.stopped = err.reason;
          entry.status = err.reason;
          break;
        }
        const status = err instanceof GnewsQueryError ? err.status : 0;
        const detail = err instanceof GnewsQueryError ? err.detail : 'error';
        report.failedQueries.push({ key: c.key, status, detail });
        entry.status = 'failed';
        continue;
      }
      anyOk = true;
      entry.fetched = res.items.length;
      report.fetched += res.items.length;
      // Free plan: the text is a cut preview ("information" in the answer / "[N chars]").
      if (res.truncatedPlan || res.items.some((a) => isTruncated(a.content))) {
        report.truncatedContent = true;
      }
      for (const a of trustedFirst(res.items, filters)) {
        const j = judge(a, filters, Date.now(), c.sports === true);
        if ('drop' in j) {
          drop(j.drop, j.title);
          continue;
        }
        const k = { ...j.keep, content: res.truncatedPlan ? null : j.keep.content };
        const saved = await save(k);
        if (saved !== 'saved') {
          drop(saved, k.title);
          continue;
        }
        report.kept += 1;
        entry.kept += 1;
        if (k.content) report.keptWithBody += 1;
        else report.keptWithoutBody += 1;
        if (report.keptTitles.length < 40) report.keptTitles.push(k.title);
      }
    }
    if (report.truncatedContent) {
      await notifyAdmins('legal_news.no_content', {
        dedupeKey: `legal_news.no_content:${utcDay()}`,
      });
    }
  }
  report.callsToday = (await todayState()).used;
  await db
    .updateTable('legal_news_settings')
    .set({
      last_run: JSON.stringify(report),
      last_run_at: startedAt,
      ...(anyOk && !report.stopped && { last_success_at: startedAt }),
    })
    .where('id', '=', 1)
    .execute();
  logger.info(
    {
      callsUsed: report.callsUsed,
      callsToday: report.callsToday,
      fetched: report.fetched,
      kept: report.kept,
      dropped: report.dropped,
      stopped: report.stopped,
      truncatedContent: report.truncatedContent,
    },
    'gnews import finished',
  );
  return report;
}

/** GET /v1/admin/legal-news/status */
export async function importStatus() {
  const [today, row] = await Promise.all([
    todayState(),
    db
      .selectFrom('legal_news_settings')
      .select(['last_run', 'last_run_at', 'last_success_at'])
      .where('id', '=', 1)
      .executeTakeFirst(),
  ]);
  return {
    provider: env.LEGAL_NEWS_PROVIDER,
    keyConfigured: env.LEGAL_NEWS_PROVIDER === 'gnews' ? gnewsProvider() !== null : false,
    showFullContent: showFullContent(),
    autoPublish: autoPublish(),
    everyHours: GNEWS.everyHours,
    callsPerRun: GNEWS.searches.length + 2,
    callsToday: today.used,
    cap: cap(),
    stoppedToday: today.stoppedAt !== null,
    stopReason: today.stopReason,
    lastRunAt: row?.last_run_at ? row.last_run_at.toISOString() : null,
    lastSuccessAt: row?.last_success_at ? row.last_success_at.toISOString() : null,
    lastRun: (row?.last_run ?? null) as GnewsReport | null,
  };
}
