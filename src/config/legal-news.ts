/**
 * Module 20c legal news import (plans/20c-legal-news.md, final decisions of 22 Dec 2026).
 * The searches live in code so a change is reviewed; the provider, key, image switch and daily
 * credit cap come from env (LEGAL_NEWS_*, NEWSDATA_API_KEY).
 */
export const NEWS_CATEGORIES = [
  'supreme_court',
  'high_courts',
  'amendments',
  'legal_news',
] as const;
export type NewsCategory = (typeof NEWS_CATEGORIES)[number];

export interface NewsSearch {
  /** Stored on each row as matched_search. */
  key: string;
  q: string;
  category: NewsCategory;
}

export const LEGAL_NEWS = {
  /** Runs at :10 past every 3rd India hour (00:10, 03:10, … IST). */
  everyHours: 3,
  /** Hourly schedules count UTC minutes: UTC :40 = IST :10. */
  minute: 40,
  /**
   * Articles older than this are skipped (the free plan has no `timeframe` filter; its results
   * are already ~12 h delayed, and runs every 3 h overlap).
   */
  maxAgeHours: 72,
  descriptionMax: 300,
  titleMax: 300,
  requestTimeoutMs: 10_000,
  /** Never more than this, whatever LEGAL_NEWS_DAILY_CREDIT_CAP says. */
  hardCapMax: 190,
  searches: [
    { key: 'supreme_court', q: '"Supreme Court" India', category: 'supreme_court' },
    { key: 'bombay_hc', q: '"Bombay High Court"', category: 'high_courts' },
    { key: 'amendment', q: 'India law amendment', category: 'amendments' },
    // Exact phrases: NewsData matches loose words broadly ("Maharashtra legal" gave market / politics
    // items). Checked on the free key 22 Dec 2026.
    {
      key: 'maharashtra',
      q: '"Maharashtra court" OR "Bombay High Court order"',
      category: 'legal_news',
    },
    { key: 'judgment', q: 'India court judgment', category: 'legal_news' },
  ] satisfies NewsSearch[],
  /** Sources found to be noise after the dry run (host names, without www.). */
  blockedDomains: [] as string[],
  /** Purge (job purge.legal_news). */
  pendingKeepDays: 14,
  rejectedKeepDays: 30,
  attribution: 'Powered by NewsData.io',
} as const;
