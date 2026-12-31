/**
 * GNews legal news import (LEGAL_NEWS_PROVIDER=gnews). The searches live here (reviewed in code);
 * the keyword lists below are only the DEFAULTS: admins change them without a deploy in the
 * `legal_news_settings` table (GET / PUT /v1/admin/legal-news/filters). Blocked publishers are in
 * `legal_news_blocked_publishers` (/v1/admin/legal-news/publishers/blocked).
 */
export const GNEWS_CATEGORIES = [
  'court',
  'legislation',
  'profession',
  'sports',
  'politics',
  'policy',
] as const;
export type GnewsCategory = (typeof GNEWS_CATEGORIES)[number];

export const GNEWS = {
  /**
   * Every 2nd UTC hour at :25 (6 searches + nation and sports headlines = 8 calls × 12 runs ≈ 96 a
   * day).
   */
  everyHours: 2,
  minute: 25,
  max: 25,
  queryMax: 200,
  requestTimeoutMs: 15_000,
  /** One call at a time, at least this far apart. */
  spacingMs: 1_000,
  maxTries: 3,
  backoffMs: 1_000,
  /** `from` when there was no successful run yet. */
  firstFromHours: 6,
  maxAgeHours: 72,
  titleMax: 300,
  descriptionMax: 600,
  contentMax: 20_000,
  /** Titles more similar than this (pg_trgm) to a stored news title are duplicates. */
  similarTitle: 0.8,
  attribution: 'Powered by GNews',
  searches: [
    {
      key: 'courts',
      q: '("Supreme Court" OR "High Court" OR judgment OR verdict OR bail OR petition)',
    },
    {
      key: 'profession',
      q: '("Bar Council" OR advocate OR lawyer OR "law firm" OR "legal profession")',
    },
    {
      key: 'legislation',
      q: '(Parliament OR bill OR ordinance OR "Law Ministry" OR amendment) AND (law OR court)',
    },
    {
      key: 'criminal_laws',
      q: '(BNS OR BNSS OR "Bharatiya Nyaya" OR IPC OR CrPC OR "Evidence Act")',
    },
    { key: 'constitution', q: '("Election Commission" OR constitutional OR "Chief Justice")' },
    { key: 'tribunals', q: '(tribunal OR NCLT OR "consumer court" OR arbitration)' },
  ],
} as const;

/** Default filter lists (lower case; matched as whole words / phrases in title + description). */
export const GNEWS_DEFAULT_FILTERS = {
  /** At least one must appear. */
  keywords: [
    'supreme court',
    'high court',
    'court',
    'judge',
    'justice',
    'judgment',
    'judgement',
    'verdict',
    'bail',
    'petition',
    'plea',
    'hearing',
    'bench',
    'tribunal',
    'nclt',
    'nclat',
    'arbitration',
    'consumer court',
    'consumer commission',
    'lawyer',
    'lawyers',
    'advocate',
    'advocates',
    'bar council',
    'bar association',
    'law firm',
    'legal',
    'law',
    'laws',
    'bill',
    'ordinance',
    'amendment',
    'parliament',
    'lok sabha',
    'rajya sabha',
    'law ministry',
    'law commission',
    'constitution',
    'constitutional',
    'election commission',
    'chief justice',
    'cji',
    'bns',
    'bnss',
    'bharatiya nyaya',
    'ipc',
    'crpc',
    'evidence act',
    'fir',
    'chargesheet',
    'acquitted',
    'convicted',
    'sentenced',
    'pil',
    'writ',
    'cbi',
    'enforcement directorate',
    'sebi',
    'regulation',
    'gazette',
    'cabinet',
    'ministry',
    'legislation',
    'statute',
    'legislative assembly',
  ],
  /** Politics: an article with one of these is kept too (legal keyword OR politics keyword). */
  politicsKeywords: [
    'election',
    'polls',
    'mla',
    'mp',
    'assembly',
    'parliament',
    'lok sabha',
    'rajya sabha',
    'cabinet',
    'minister',
    'governor',
    'chief minister',
  ],
  /**
   * Sports: an article with one of these is kept too (category sports). Everything from the sports
   * headlines call counts as sports even without one.
   */
  sportsKeywords: [
    'sports',
    'cricket',
    'ipl',
    'bcci',
    'test match',
    'odi',
    't20',
    'world cup',
    'football',
    'fifa',
    'isl',
    'hockey',
    'tennis',
    'badminton',
    'kabaddi',
    'chess',
    'olympics',
    'olympic',
    'athletics',
    'javelin',
    'wrestling',
    'boxing',
    'archery',
    'medal',
    'tournament',
  ],
  /** Any of these → dropped (whole word, plurals too: "recipe" also catches "recipes"). */
  blockedWords: [
    'celebrity',
    'bollywood',
    'tollywood',
    'horoscope',
    'astrology',
    'zodiac',
    'tarot',
    'viral video',
    'gossip',
    'dating',
    'estranged wife',
    'affair',
    'extramarital',
    'recipe',
    'lottery',
    'betting',
    'satta',
    'box office',
    'web series',
    'trailer',
    'beheaded',
    'gruesome',
    'mutilated',
    'dismembered',
    'stock tips',
    'sensex today',
    'weather today',
    'bigg boss',
  ],
  /**
   * Removed from the text before the blocklist check, so "affair" never drops "Ministry of
   * Corporate Affairs".
   */
  allowedPhrases: [
    'corporate affairs',
    'external affairs',
    'home affairs',
    'consumer affairs',
    'legal affairs',
    'parliamentary affairs',
    'minority affairs',
    'tribal affairs',
    'public affairs',
  ],
  /** Host names (without www.). Processed first, so they win the duplicate checks. */
  trustedPublishers: [
    'livelaw.in',
    'barandbench.com',
    'scobserver.in',
    'thehindu.com',
    'indianexpress.com',
    'hindustantimes.com',
    'timesofindia.indiatimes.com',
    'theprint.in',
    'scroll.in',
    'ndtv.com',
  ],
};
export interface GnewsFilters {
  keywords: string[];
  politicsKeywords: string[];
  sportsKeywords: string[];
  blockedWords: string[];
  allowedPhrases: string[];
  trustedPublishers: string[];
  /** From legal_news_blocked_publishers. */
  blockedPublishers: string[];
}

/**
 * Category by keywords (first match wins: court, legislation, profession, then sports and politics
 * from the admin-editable lists; none → policy).
 */
export const GNEWS_CATEGORY_WORDS: Record<
  Exclude<GnewsCategory, 'politics' | 'sports'>,
  string[]
> = {
  court: [
    'supreme court',
    'high court',
    'court',
    'judge',
    'judgment',
    'judgement',
    'verdict',
    'bail',
    'bench',
    'tribunal',
    'nclt',
    'arbitration',
    'petition',
    'plea',
    'hearing',
    'chief justice',
  ],
  legislation: [
    'bill',
    'ordinance',
    'amendment',
    'parliament',
    'lok sabha',
    'rajya sabha',
    'bns',
    'bnss',
    'bharatiya nyaya',
    'ipc',
    'crpc',
    'evidence act',
    'law commission',
    'gazette',
    'legislation',
  ],
  profession: [
    'bar council',
    'bar association',
    'advocate',
    'advocates',
    'lawyer',
    'lawyers',
    'law firm',
    'legal profession',
  ],
  policy: [],
};
