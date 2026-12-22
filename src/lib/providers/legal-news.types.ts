/**
 * Legal news providers (Module 20c, plans/20c-legal-news.md). A provider makes ONE request per
 * `search()` call and returns metadata only: the article text and AI fields are dropped by the
 * mapper and never reach the service. `none` makes no request at all.
 */
export interface NewsItem {
  providerId: string;
  title: string;
  description: string | null;
  publisher: string | null;
  publishedAt: string | null;
  url: string;
  imageUrl: string | null;
  language: string | null;
  duplicate: boolean;
}

export interface NewsSearchResult {
  items: NewsItem[];
  totalResults: number | null;
}

export interface LegalNewsProvider {
  readonly name: 'none' | 'newsdata' | string;
  search(q: string): Promise<NewsSearchResult>;
}

/** The provider said "too many requests": stop this run. */
export class NewsRateLimitedError extends Error {
  constructor() {
    super('news provider: rate limited');
    this.name = 'NewsRateLimitedError';
  }
}

/** Any other provider failure. Never carries the key, the URL or the response body. */
export class NewsProviderError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
  ) {
    super(`news provider: HTTP ${status}${code ? ` (${code})` : ''}`);
    this.name = 'NewsProviderError';
  }
}
