import { GNEWS } from '../../config/legal-news-gnews.js';
import { logger } from '../logger.js';

/**
 * GNews client (API v4). GET only, only https://gnews.io/api/v4/search and /top-headlines. The key
 * goes in the X-Api-Key header, never in the URL, a log line or an error. Requests run one at a
 * time, at least 1 s apart. Retries: 429 (and 500/503) up to 3 tries with backoff 1 s, 2 s, …
 */
export const GNEWS_BASE_URL = 'https://gnews.io';
const PATHS = ['/api/v4/search', '/api/v4/top-headlines'] as const;

export interface GnewsArticle {
  gnewsId: string | null;
  title: string;
  description: string | null;
  content: string | null;
  url: string;
  imageUrl: string | null;
  publishedAt: string | null;
  lang: string | null;
  sourceName: string | null;
  sourceUrl: string | null;
  sourceCountry: string | null;
}

export interface GnewsResult {
  items: GnewsArticle[];
  totalArticles: number | null;
  /** The free plan adds an "information" note (content cut to a few hundred characters). */
  truncatedPlan: boolean;
  /** HTTP calls made, retries included (each one counts toward the GNews quota). */
  calls: number;
}

export type GnewsStop = 'invalid_key' | 'quota' | 'verify_email';
/** 401 / 403: stop the run (and, for the key / quota, the day). */
export class GnewsStopError extends Error {
  constructor(
    readonly reason: GnewsStop,
    readonly calls: number,
  ) {
    super(`gnews: ${reason}`);
    this.name = 'GnewsStopError';
  }
}
/** 400 (bad query) or a failure after the retries: skip this query. `detail` = GNews's own text. */
export class GnewsQueryError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string | null,
    readonly calls: number,
  ) {
    super(`gnews: HTTP ${status}`);
    this.name = 'GnewsQueryError';
  }
}

export interface GnewsProvider {
  readonly name: 'gnews';
  search(q: string, opts: { from: Date }): Promise<GnewsResult>;
  topHeadlines(category: 'nation' | 'sports'): Promise<GnewsResult>;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

/**
 * A query for GNews: words with characters other than letters/digits are quoted (unless already
 * part of a quoted phrase); operators and brackets kept; at most 200 characters.
 */
export function gnewsQuery(q: string): string {
  const tokens = q.match(/"[^"]*"|\(|\)|[^\s()"]+/g) ?? [];
  const out = tokens
    .map((t) => {
      if (t.startsWith('"') || t === '(' || t === ')' || /^(AND|OR|NOT)$/.test(t)) return t;
      return /^[\p{L}\p{N}]+$/u.test(t) ? t : `"${t.replace(/"/g, '')}"`;
    })
    .join(' ')
    .replace(/\( /g, '(')
    .replace(/ \)/g, ')');
  if (out.length > GNEWS.queryMax) throw new Error(`gnews query longer than ${GNEWS.queryMax}`);
  return out;
}

export function gnewsSearchUrl(q: string, from: Date): string {
  const u = new URL('/api/v4/search', GNEWS_BASE_URL);
  u.searchParams.set('q', gnewsQuery(q));
  u.searchParams.set('lang', 'en');
  u.searchParams.set('country', 'in');
  u.searchParams.set('max', String(GNEWS.max));
  u.searchParams.set('in', 'title,description');
  u.searchParams.set('sortby', 'publishedAt');
  u.searchParams.set('from', from.toISOString().replace(/\.\d{3}Z$/, 'Z'));
  u.searchParams.set('nullable', 'image');
  return u.toString();
}

export function gnewsHeadlinesUrl(category: 'nation' | 'sports' = 'nation'): string {
  const u = new URL('/api/v4/top-headlines', GNEWS_BASE_URL);
  u.searchParams.set('category', category);
  u.searchParams.set('lang', 'en');
  u.searchParams.set('country', 'in');
  u.searchParams.set('max', String(GNEWS.max));
  return u.toString();
}

/** One API article → GnewsArticle, or null without a title or a link. */
export function mapGnewsArticle(raw: unknown): GnewsArticle | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  const source = (a.source ?? {}) as Record<string, unknown>;
  const title = str(a.title);
  const url = str(a.url);
  if (!title || !url) return null;
  return {
    gnewsId: str(a.id),
    title,
    description: str(a.description),
    content: str(a.content),
    url,
    imageUrl: str(a.image),
    publishedAt: str(a.publishedAt),
    lang: str(a.lang),
    sourceName: str(source.name),
    sourceUrl: str(source.url),
    sourceCountry: str(source.country),
  };
}

/** GNews's error text (`errors` array or object), cut short. Never contains the key. */
function errorText(body: unknown): string | null {
  const b = (body ?? {}) as Record<string, unknown>;
  const e = b.errors;
  const parts = Array.isArray(e)
    ? e.map(String)
    : e && typeof e === 'object'
      ? Object.values(e).map(String)
      : [str(b.message) ?? ''];
  const text = parts.join(' ').trim();
  return text ? text.slice(0, 300) : null;
}

export const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createGnewsProvider(opts: {
  apiKey: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): GnewsProvider {
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? realSleep;
  let lastCallAt = 0;

  async function call(url: string): Promise<GnewsResult> {
    const parsed = new URL(url);
    if (parsed.origin !== GNEWS_BASE_URL || !PATHS.includes(parsed.pathname as never)) {
      throw new GnewsQueryError(0, 'blocked url', 0);
    }
    let calls = 0;
    for (let attempt = 1; ; attempt += 1) {
      const wait = lastCallAt + GNEWS.spacingMs - Date.now();
      if (wait > 0) await sleep(wait);
      lastCallAt = Date.now();
      calls += 1;
      let res: Response;
      try {
        res = await doFetch(url, {
          method: 'GET',
          headers: { accept: 'application/json', 'X-Api-Key': opts.apiKey },
          signal: AbortSignal.timeout(GNEWS.requestTimeoutMs),
        });
      } catch {
        if (attempt < GNEWS.maxTries) {
          await sleep(GNEWS.backoffMs * 2 ** (attempt - 1));
          continue;
        }
        throw new GnewsQueryError(0, 'network error', calls);
      }
      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      const s = res.status;
      if (s === 429 || s === 500 || s === 503) {
        if (attempt < GNEWS.maxTries) {
          await sleep(GNEWS.backoffMs * 2 ** (attempt - 1));
          continue;
        }
        if (s === 429) throw new GnewsStopError('quota', calls);
        throw new GnewsQueryError(s, errorText(body), calls);
      }
      if (s === 401) throw new GnewsStopError('invalid_key', calls);
      if (s === 403) {
        const text = (errorText(body) ?? '').toLowerCase();
        if (/e-?mail/.test(text)) throw new GnewsStopError('verify_email', calls);
        // GNews docs: 403 = daily quota reached (or the account email not verified yet).
        throw new GnewsStopError('quota', calls);
      }
      const b = (body ?? {}) as Record<string, unknown>;
      if (!res.ok || !Array.isArray(b.articles)) {
        const detail = errorText(body);
        if (s === 400) logger.warn({ status: s, gnewsError: detail }, 'gnews: query refused');
        throw new GnewsQueryError(s, res.ok ? 'bad body' : detail, calls);
      }
      return {
        items: b.articles.map(mapGnewsArticle).filter((x): x is GnewsArticle => x !== null),
        totalArticles: typeof b.totalArticles === 'number' ? b.totalArticles : null,
        truncatedPlan: b.information !== undefined && b.information !== null,
        calls,
      };
    }
  }

  return {
    name: 'gnews',
    search: (q, { from }) => call(gnewsSearchUrl(q, from)),
    topHeadlines: (category) => call(gnewsHeadlinesUrl(category)),
  };
}
