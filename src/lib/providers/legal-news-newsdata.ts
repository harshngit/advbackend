import { LEGAL_NEWS } from '../../config/legal-news.js';
import {
  NewsProviderError,
  NewsRateLimitedError,
  type LegalNewsProvider,
  type NewsItem,
  type NewsSearchResult,
} from './legal-news.types.js';

/**
 * NewsData.io client (API v2, GET /api/2/news). Only this host and path, GET only. The key is
 * sent in the X-ACCESS-KEY header, never in the URL, and never appears in an error or a log line.
 * Free plan: only q + country + language are sent. `content`, `timeframe`, `size` and
 * `remove_duplicate` are left out (`content` → 403 AccessDenied on the free plan, checked 22 Dec 2026);
 * the free plan returns 10 per request, repeats are dropped by our own dedupe and too-old items by
 * `LEGAL_NEWS.maxAgeHours`. The mapper ignores `content` / `ai` fields.
 */
export const NEWSDATA_BASE_URL = 'https://newsdata.io';
const PATH = '/api/2/news';

export interface NewsdataOptions {
  apiKey: string;
  fetch?: typeof fetch;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

/** One API result → NewsItem, or null when it has no id, title or link. */
export function mapNewsdataArticle(raw: unknown): NewsItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  const media = (a.media ?? {}) as Record<string, unknown>;
  const source = (a.source ?? {}) as Record<string, unknown>;
  // Older field names (API v1) are accepted too, so a shape change doesn't silently drop items.
  const providerId = str(a.id) ?? str(a.article_id);
  const title = str(a.title);
  const url = str(a.url) ?? str(a.link);
  if (!providerId || !title || !url) return null;
  return {
    providerId,
    title,
    description: str(a.meta_description) ?? str(a.description),
    publisher: str(source.name) ?? str(a.source_name) ?? str(a.source_id),
    publishedAt: str(a.published_at) ?? str(a.pubDate),
    url,
    imageUrl: str(media.image_url) ?? str(a.image_url),
    language: str(a.language),
    duplicate: a.duplicate === true,
  };
}

export function newsdataSearchUrl(q: string): string {
  const u = new URL(PATH, NEWSDATA_BASE_URL);
  u.searchParams.set('q', q);
  u.searchParams.set('country', 'in');
  u.searchParams.set('language', 'en');
  return u.toString();
}

export function createNewsdataProvider(opts: NewsdataOptions): LegalNewsProvider {
  const doFetch = opts.fetch ?? fetch;
  return {
    name: 'newsdata',
    async search(q: string): Promise<NewsSearchResult> {
      const url = newsdataSearchUrl(q);
      const parsed = new URL(url);
      if (parsed.origin !== NEWSDATA_BASE_URL || parsed.pathname !== PATH) {
        throw new NewsProviderError(0, 'BLOCKED_URL');
      }
      const res = await doFetch(url, {
        method: 'GET',
        headers: { 'X-ACCESS-KEY': opts.apiKey, accept: 'application/json' },
        signal: AbortSignal.timeout(LEGAL_NEWS.requestTimeoutMs),
      });
      let body: Record<string, unknown> | null = null;
      try {
        body = (await res.json()) as Record<string, unknown>;
      } catch {
        body = null;
      }
      const errorCode = (() => {
        const r = body?.results as Record<string, unknown> | undefined;
        return str(r?.code) ?? str(body?.code);
      })();
      if (res.status === 429 || errorCode === 'RateLimitExceeded') throw new NewsRateLimitedError();
      if (!res.ok || body?.status !== 'success' || !Array.isArray(body.results)) {
        throw new NewsProviderError(res.status, errorCode ? errorCode.slice(0, 60) : null);
      }
      const items = body.results.map(mapNewsdataArticle).filter((x): x is NewsItem => x !== null);
      const total = body.total_results ?? body.totalResults;
      return { items, totalResults: typeof total === 'number' ? total : null };
    },
  };
}
