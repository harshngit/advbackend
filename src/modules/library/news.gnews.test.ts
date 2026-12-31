import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { resetState } from '../../../tests/helpers/db.js';
import { call, person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { GNEWS } from '../../config/legal-news-gnews.js';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { logger } from '../../lib/logger.js';
import {
  createGnewsProvider,
  gnewsQuery,
  gnewsSearchUrl,
  type GnewsProvider,
} from '../../lib/providers/legal-news-gnews.js';
import { setNewsImagesForTests } from './news.app.js';
import {
  cleanContent,
  hasWord,
  isTruncated,
  runGnewsImport,
  setGnewsAutoPublishForTests,
  setGnewsCapForTests,
  setShowFullContentForTests,
  todayState,
  withoutPhrases,
} from './news.gnews.js';

vi.setConfig({ testTimeout: 60_000 });
const app = createApp();
const KEY = '0123456789abcdef0123456789abcdef';
const HOUR = 3600_000;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().replace(/\.\d{3}Z$/, 'Z');

let n = 0;
type Raw = Record<string, unknown>;
const article = (over: Raw = {}, source: Raw = {}): Raw => {
  n += 1;
  return {
    id: `g-${n}-${Math.random().toString(36).slice(2, 8)}`,
    title: `Supreme Court grants bail to accused in land case number ${n} ${Math.random().toString(36).slice(2)}`,
    description: 'The bench said the petition raised serious questions of law.',
    content: 'First paragraph of the judgment report.\n\nSecond paragraph with <b>details</b>.',
    url: `https://www.livelaw.in/news/${n}-${Math.random().toString(36).slice(2)}`,
    image: `https://img.livelaw.in/${n}.jpg`,
    publishedAt: iso(2 * HOUR),
    lang: 'en',
    source: { id: 'll', name: 'LiveLaw', url: 'https://www.livelaw.in', country: 'in', ...source },
    ...over,
  };
};

interface Answer {
  status?: number;
  body?: unknown;
}
/** A fake fetch: one answer per call, in order (the last one repeats); records url + headers. */
function fakeFetch(answers: Answer[]) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  let i = 0;
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) } });
    const a = answers[Math.min(i, answers.length - 1)] ?? { body: { articles: [] } };
    i += 1;
    return new Response(JSON.stringify(a.body ?? { totalArticles: 0, articles: [] }), {
      status: a.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const ok = (articles: Raw[], extra: Raw = {}): Answer => ({
  body: { totalArticles: articles.length, articles, ...extra },
});
const empty = ok([]);
const sleeps: number[] = [];
const provider = (
  answers: Answer[],
): { p: GnewsProvider; calls: ReturnType<typeof fakeFetch>['calls'] } => {
  const { f, calls } = fakeFetch(answers);
  return {
    p: createGnewsProvider({
      apiKey: KEY,
      fetch: f,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    }),
    calls,
  };
};
/** One run = 6 searches + nation and sports headlines (8 calls). */
const run = (first: Answer[], rest: Answer = empty) =>
  provider([...first, ...Array(GNEWS.searches.length + 2).fill(rest)]);

const news = () =>
  db
    .selectFrom('legal_updates')
    .selectAll()
    .where('source_type', '=', 'news')
    .orderBy('created_at')
    .execute();
const adminAlerts = (type: string) =>
  db.selectFrom('admin_notifications').select('id').where('type', '=', type).execute();

beforeEach(async () => {
  await resetState();
  sleeps.length = 0;
  setGnewsAutoPublishForTests(true);
  setShowFullContentForTests(true);
  setNewsImagesForTests(true);
});
afterEach(() => {
  setGnewsAutoPublishForTests(null);
  setShowFullContentForTests(null);
  setGnewsCapForTests(null);
  setNewsImagesForTests(null);
  vi.restoreAllMocks();
});

describe('gnews adapter', () => {
  it('key in the X-Api-Key header, never in the URL or a log line; the request has the spec params', async () => {
    const logs: string[] = [];
    for (const level of ['info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(logger, level).mockImplementation(((...a: unknown[]) => {
        logs.push(JSON.stringify(a));
      }) as never);
    }
    const { p, calls } = run([ok([article()]), { status: 400, body: { errors: ['bad q'] } }]);
    await runGnewsImport(p);
    expect(calls).toHaveLength(8);
    for (const c of calls) {
      expect(c.url).not.toContain(KEY);
      expect(c.headers['X-Api-Key']).toBe(KEY);
    }
    const u = new URL(calls[0]!.url);
    expect(u.origin + u.pathname).toBe('https://gnews.io/api/v4/search');
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      lang: 'en',
      country: 'in',
      max: '25',
      in: 'title,description',
      sortby: 'publishedAt',
      nullable: 'image',
    });
    expect(u.searchParams.get('from')).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(u.searchParams.has('truncate')).toBe(false);
    expect(u.searchParams.has('apikey')).toBe(false);
    const h = new URL(calls[6]!.url);
    expect(h.pathname).toBe('/api/v4/top-headlines');
    expect(Object.fromEntries(h.searchParams)).toEqual({
      category: 'nation',
      lang: 'en',
      country: 'in',
      max: '25',
    });
    const sp = new URL(calls[7]!.url);
    expect(sp.pathname).toBe('/api/v4/top-headlines');
    expect(Object.fromEntries(sp.searchParams)).toEqual({
      category: 'sports',
      lang: 'en',
      country: 'in',
      max: '25',
    });
    for (const c of calls) expect(c.headers['X-Api-Key']).toBe(KEY);
    expect(logs.join('\n')).not.toContain(KEY);
    expect(logs.join('\n')).toContain('bad q');
    // One call at a time, ≥ 1 s apart.
    expect(sleeps.every((ms) => ms <= 1000)).toBe(true);
  });

  it('queries: ≤ 200 chars, words with symbols quoted, operators kept; too long → error', () => {
    for (const s of GNEWS.searches) {
      const q = gnewsQuery(s.q);
      expect(q.length).toBeLessThanOrEqual(200);
      expect(new URL(gnewsSearchUrl(s.q, new Date())).searchParams.get('q')).toBe(q);
    }
    expect(gnewsQuery('(Section-302 OR "High Court") AND bail')).toBe(
      '("Section-302" OR "High Court") AND bail',
    );
    expect(gnewsQuery('BNS.2023 OR IPC')).toBe('"BNS.2023" OR IPC');
    expect(() => gnewsQuery('word '.repeat(50))).toThrow();
  });

  it('second run asks from the last successful run', async () => {
    await runGnewsImport(run([]).p);
    const row = await db
      .selectFrom('legal_news_settings')
      .select('last_success_at')
      .executeTakeFirstOrThrow();
    const { p, calls } = run([]);
    await runGnewsImport(p);
    expect(new URL(calls[0]!.url).searchParams.get('from')).toBe(
      row.last_success_at!.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    );
  });
});

describe('gnews errors', () => {
  it('400 → that query skipped (GNews text logged), the others still run', async () => {
    const { p, calls } = run([
      { status: 400, body: { errors: ['q is invalid'] } },
      ok([article()]),
    ]);
    const r = await runGnewsImport(p);
    expect(calls).toHaveLength(8);
    expect(r.failedQueries).toEqual([{ key: 'courts', status: 400, detail: 'q is invalid' }]);
    expect(r.kept).toBe(1);
    expect(r.stopped).toBeNull();
  });

  it('401 → stop, "API key invalid" alert once, no more calls today', async () => {
    await signedInAdmin(app, ['super']);
    const { p, calls } = run([{ status: 401, body: { errors: ['bad key'] } }]);
    const r = await runGnewsImport(p);
    expect(r.stopped).toBe('invalid_key');
    expect(calls).toHaveLength(1);
    expect(await adminAlerts('legal_news.invalid_key')).toHaveLength(1);
    const again = run([ok([article()])]);
    expect((await runGnewsImport(again.p)).stopped).toBe('invalid_key');
    expect(again.calls).toHaveLength(0);
    expect(await adminAlerts('legal_news.invalid_key')).toHaveLength(1);
  });

  it('403 quota → stopped until 00:00 UTC (one alert); 403 email → "verify GNews email"', async () => {
    await signedInAdmin(app, ['super']);
    const a = run([
      ok([article()]),
      { status: 403, body: { errors: ['You have reached your request limit for today'] } },
    ]);
    const r = await runGnewsImport(a.p);
    expect(r).toMatchObject({ stopped: 'quota', kept: 1 });
    expect(a.calls).toHaveLength(2);
    expect((await todayState()).stopReason).toBe('quota');
    expect(await adminAlerts('legal_news.quota')).toHaveLength(1);

    await resetState();
    await signedInAdmin(app, ['super']);
    const b = run([{ status: 403, body: { errors: ['Please verify your email address'] } }]);
    expect((await runGnewsImport(b.p)).stopped).toBe('verify_email');
    expect(await adminAlerts('legal_news.verify_email')).toHaveLength(1);
  });

  it('429 → wait 1 s, 2 s (backoff), max 3 tries; every try counts toward the cap', async () => {
    const { p, calls } = run([{ status: 429 }, { status: 429 }, ok([article()])]);
    const r = await runGnewsImport(p);
    expect(sleeps.filter((ms) => ms >= 1000)).toEqual(expect.arrayContaining([1000, 2000]));
    expect(r.kept).toBe(1);
    expect(calls).toHaveLength(10);
    expect(r.callsUsed).toBe(10);
    expect((await todayState()).used).toBe(10);

    await resetState();
    const all = run([{ status: 429 }, { status: 429 }, { status: 429 }]);
    expect((await runGnewsImport(all.p)).stopped).toBe('quota');
    expect(all.calls).toHaveLength(3);
  });

  it('500 / 503 → retried with backoff (max 3), then the query is skipped', async () => {
    const a = run([{ status: 500 }, ok([article()])]);
    expect((await runGnewsImport(a.p)).kept).toBe(1);
    await resetState();
    const b = run([{ status: 503 }, { status: 503 }, { status: 503 }]);
    const r = await runGnewsImport(b.p);
    expect(r.failedQueries[0]).toMatchObject({ key: 'courts', status: 503 });
    expect(r.stopped).toBeNull();
    expect(b.calls).toHaveLength(3 + 7);
  });

  it('daily cap (UTC): no call past GNEWS_DAILY_REQUEST_CAP', async () => {
    setGnewsCapForTests(3);
    const { p, calls } = run([]);
    const r = await runGnewsImport(p);
    expect(calls).toHaveLength(3);
    expect(r).toMatchObject({ stopped: 'cap', callsToday: 3, cap: 3 });
    const again = run([]);
    await runGnewsImport(again.p);
    expect(again.calls).toHaveLength(0);
  });

  it('job: every 2 h at :25, off without provider gnews; NewsData no longer scheduled', () => {
    const job = PERIODIC_JOBS.find((j) => j.name === 'legal_news.gnews_import')!;
    expect(job.schedule).toEqual({ kind: 'hourly', minute: 25, everyHours: 2 });
    expect(job.enabled).toBe(false);
    expect(PERIODIC_JOBS.find((j) => j.name === 'legal_news.import')!.enabled).toBe(false);
  });
});

describe('gnews: no weird news', () => {
  it('blocklist: whole word + plurals (s / es / ies); allow-phrases keep the "Affairs" ministries', () => {
    expect(hasWord('Ten best recipes', ['recipe'])).toBe('recipe');
    expect(hasWord('State lotteries banned', ['lottery'])).toBe('lottery');
    expect(hasWord('Top celebrities at the gala', ['celebrity'])).toBe('celebrity');
    expect(hasWord('New taxes notified', ['tax'])).toBe('tax');
    expect(hasWord('Recipeasy launch', ['recipe'])).toBeNull();
    expect(hasWord('Dateline Delhi', ['dating'])).toBeNull();
    expect(hasWord('His extramarital affairs', ['affair'])).toBe('affair');
    for (const ministry of ['Corporate Affairs', 'External Affairs', 'Home Affairs']) {
      const text = `Ministry of ${ministry} issues new rules`;
      expect(
        hasWord(withoutPhrases(text, ['corporate affairs', 'external affairs', 'home affairs']), [
          'affair',
        ]),
      ).toBeNull();
    }
  });

  it('blocklist on import: plurals dropped, "Affairs" ministries kept, allow-phrases editable', async () => {
    const items = [
      article({ title: 'Ten best monsoon recipes for lawyers', description: 'cooking' }),
      article({ title: 'State lotteries challenged in High Court', description: 'petition' }),
      article({ title: 'Minister in extramarital affairs row', description: 'claims' }),
      article({
        title: 'External Affairs Ministry briefs Parliament on treaty',
        description: 'law',
      }),
      article({
        title: 'Home Affairs ministry notifies new criminal law rules',
        description: 'BNSS',
      }),
    ];
    const r = await runGnewsImport(run([ok(items)]).p);
    expect(r.kept).toBe(2);
    expect(r.dropped.blocked_word).toBe(3);
    const mod = await signedInAdmin(app, ['moderator']);
    const st = (await import('supertest')).default;
    const auth = { Authorization: `Bearer ${mod.accessToken}` };
    expect(
      (await st(app).get('/v1/admin/legal-news/filters').set(auth)).body.allowedPhrases,
    ).toContain('corporate affairs');
    const put = await st(app)
      .put('/v1/admin/legal-news/filters')
      .set(auth)
      .send({ allowedPhrases: [] });
    expect(put.body.allowedPhrases).toEqual([]);
    const again = await runGnewsImport(
      run([
        ok([
          article({ title: 'Corporate Affairs ministry tightens company law', description: 'x' }),
        ]),
      ]).p,
    );
    expect(again.dropped.blocked_word).toBe(1);
  });

  it('sports: everything from the sports headlines is kept as sports (blocklist still applies); sports keywords elsewhere too', async () => {
    const fromSearch = article({
      title: 'India clinch hockey series against Australia',
      description: 'A fine win.',
    });
    const noKeyword = article({
      title: 'Neeraj Chopra wins gold in Doha',
      description: 'A new season best.',
    });
    const gossip = article({
      title: 'Star batter dating rumours swirl',
      description: 'Fans react.',
    });
    const betting = article({
      title: 'Fantasy betting apps flood match ads',
      description: 'Ads everywhere.',
    });
    const courtCase = article({
      title: 'Supreme Court hears BCCI election plea',
      description: 'The bench said.',
    });
    // calls: 6 searches (1st has the hockey item), nation headlines, sports headlines
    const answers: Answer[] = [
      ok([fromSearch]),
      ...Array(5).fill(empty),
      empty,
      ok([noKeyword, gossip, betting, courtCase]),
    ];
    const r = await runGnewsImport(provider(answers).p);
    expect(r.byQuery.top_headlines_sports).toMatchObject({ fetched: 4, kept: 2, status: 'ok' });
    expect(r.dropped.blocked_word).toBe(2);
    const rows = await news();
    expect(rows.map((x) => [x.title.slice(0, 18), x.news_category]).sort()).toEqual([
      ['India clinch hocke', 'sports'],
      ['Neeraj Chopra wins', 'sports'],
      ['Supreme Court hear', 'court'],
    ]);
    const c = await person(app, 'client');
    const list = await call(app, c.token).get('/v1/legal-news?category=sports');
    expect(list.body.items).toHaveLength(2);
    // Admin-editable like the other lists.
    const mod = await signedInAdmin(app, ['moderator']);
    const st = (await import('supertest')).default;
    const auth = { Authorization: `Bearer ${mod.accessToken}` };
    expect(
      (await st(app).get('/v1/admin/legal-news/filters').set(auth)).body.sportsKeywords,
    ).toContain('cricket');
    const put = await st(app)
      .put('/v1/admin/legal-news/filters')
      .set(auth)
      .send({ sportsKeywords: ['Kabaddi'] });
    expect(put.body.sportsKeywords).toEqual(['kabaddi']);
  });

  it('politics: kept with a politics keyword (category politics); blocklist still wins (exact words)', async () => {
    const mla = article({
      title: 'Setback For AAP In Punjab As 11 MLAs Switch Sides Ahead Of 2027 Polls',
      description: 'Party leaders meet.',
    });
    const cm = article({
      title: 'Chief Minister meets Governor over new cabinet list',
      description: 'Talks in the capital.',
    });
    const mca = article({
      title: 'Ministry of Corporate Affairs tightens rules for company directors',
      description: 'The minister said.',
    });
    const wife = article({
      title: 'Cricketer estranged wife seeks to contest election against him',
      description: 'Polls ahead.',
    });
    const affair = article({ title: 'MLA caught in affair, says report', description: 'x' });
    const none = article({ title: 'Avalanche strikes Gurez area', description: 'Over 60 missing' });
    const r = await runGnewsImport(run([ok([mla, cm, mca, wife, affair, none])]).p);
    expect(r.kept).toBe(3);
    expect(r.dropped).toMatchObject({ blocked_word: 2, no_legal_keyword: 1 });
    expect((await news()).map((x) => [x.title.slice(0, 20), x.news_category])).toEqual([
      ['Setback For AAP In P', 'politics'],
      ['Chief Minister meets', 'politics'],
      ['Ministry of Corporat', 'politics'],
    ]);
    // Admin-editable like the other lists.
    const mod = await signedInAdmin(app, ['moderator']);
    const st = (await import('supertest')).default;
    const auth = { Authorization: `Bearer ${mod.accessToken}` };
    expect(
      (await st(app).get('/v1/admin/legal-news/filters').set(auth)).body.politicsKeywords,
    ).toContain('mla');
    const put = await st(app)
      .put('/v1/admin/legal-news/filters')
      .set(auth)
      .send({ politicsKeywords: ['Governor'] });
    expect(put.body.politicsKeywords).toEqual(['governor']);
    const again = await runGnewsImport(
      run([ok([article({ title: 'Two MLAs resign from party today', description: 'y' })])]).p,
    );
    expect(again.dropped.no_legal_keyword).toBe(1);
    const c = await person(app, 'client');
    expect(
      (await call(app, c.token).get('/v1/legal-news?category=politics')).body.items,
    ).toHaveLength(3);
  });

  it('article text: inline tags removed without a space, block tags → paragraphs', () => {
    expect(cleanContent('with <b>details</b>.')).toBe('with details.');
    expect(cleanContent('end.</p><p>Next')).toBe('end.\n\nNext');
    expect(
      cleanContent(
        '<h2>Title</h2><div>A <i>b</i> <a href="x">c</a> <span>d</span> <strong>e</strong> <em>f</em>.</div>' +
          '<ul><li>one</li><li>two</li></ul>x<br>y<br/>\n\n\n\nz <script>alert(1)</script>',
      ),
    ).toBe('Title\n\nA b c d e f.\n\none\n\ntwo\n\nx\n\ny\n\nz');
  });

  it('keeps legal items, drops sports / celebrity / astrology / no keyword / non-English / old / no source', async () => {
    const keep1 = article();
    const keep2 = article({
      title: 'Bar Council of India issues new rules for advocates',
      description: null,
    });
    const keep3 = article({
      title: 'Lok Sabha passes the bill amending the Companies law',
      description: 'Parliament approves the amendment.',
    });
    // Sports news is kept now (category sports).
    const keep4 = article({
      title: 'IPL 2027: Mumbai beat Chennai in a thriller',
      description: 'cricket fans cheer',
    });
    const dropped = [
      article({ title: 'Bollywood celebrity spotted at court hearing', description: 'gossip' }),
      article({ title: 'Your horoscope for today: court case luck', description: 'astrology' }),
      article({ title: 'Ten best monsoon recipes for the weekend', description: 'cooking' }),
      article({ title: 'Mumbai rains: local trains delayed', description: 'commuters stuck' }),
      article({ title: 'सुप्रीम कोर्ट ने जमानत दी', description: 'हिंदी समाचार', lang: 'hi' }),
      article({ publishedAt: iso(73 * HOUR) }),
      article({}, { name: '' }),
      article({ title: '' }),
    ];
    const { p } = run([ok([keep1, keep2, keep3, keep4, ...dropped])]);
    const r = await runGnewsImport(p);
    expect(r.kept).toBe(4);
    expect(r.dropped).toMatchObject({
      blocked_word: 3,
      no_legal_keyword: 1,
      not_english: 1,
      too_old: 1,
      no_source: 1,
    });
    const rows = await news();
    expect(rows.map((x) => x.news_category)).toEqual([
      'court',
      'profession',
      'legislation',
      'sports',
    ]);
    expect(rows.every((x) => x.provider === 'gnews' && x.status === 'published')).toBe(true);
    expect(rows[0]).toMatchObject({
      source: 'LiveLaw',
      source_home_url: 'https://www.livelaw.in',
      source_country: 'in',
      source_host: 'livelaw.in',
      body_available: true,
      image_url: keep1.image,
      gnews_id: keep1.id,
    });
    // Plain text: no tags, paragraphs kept.
    expect(rows[0]!.content_text).toBe(
      'First paragraph of the judgment report.\n\nSecond paragraph with details.',
    );
  });

  it('duplicates: same GNews id, same link, very similar title (also across runs; trusted first)', async () => {
    const a = article();
    const sameId = { ...article(), id: a.id };
    const sameUrl = { ...article(), url: `${a.url as string}?utm_source=x` };
    const similar = { ...article(), title: `${a.title as string}.` };
    const fromOther = article(
      { title: a.title, url: 'https://randomblog.example/x' },
      {
        name: 'Random Blog',
        url: 'https://randomblog.example',
      },
    );
    const { p } = run([ok([fromOther, a, sameId, sameUrl, similar])]);
    const r = await runGnewsImport(p);
    expect(r.kept).toBe(1);
    expect((await news())[0]!.source).toBe('LiveLaw');
    expect(r.dropped).toMatchObject({ duplicate_id: 1, duplicate_url: 1, similar_title: 2 });
    const again = await runGnewsImport(run([ok([a])]).p);
    expect(again.kept).toBe(0);
  });

  it('cut content ("[N chars]") → saved without body; "information" (free plan) → no bodies; one alert a day', async () => {
    await signedInAdmin(app, ['super']);
    expect(isTruncated('Some text... [2345 chars]')).toBe(true);
    expect(isTruncated('Full text.')).toBe(false);
    const cut = article({ content: 'The court said that... [2345 chars]' });
    const full = article();
    const r = await runGnewsImport(run([ok([cut, full])]).p);
    expect(r).toMatchObject({
      kept: 2,
      keptWithBody: 1,
      keptWithoutBody: 1,
      truncatedContent: true,
    });
    const rows = await news();
    expect(rows.map((x) => [x.body_available, x.content_text === null])).toEqual([
      [false, true],
      [true, false],
    ]);
    const free = await runGnewsImport(
      run([ok([article()], { information: { truncated: 'upgrade for full content' } })]).p,
    );
    expect(free).toMatchObject({ kept: 1, keptWithBody: 0 });
    expect(await adminAlerts('legal_news.no_content')).toHaveLength(1);
  });
});

describe('/v1/legal-news', () => {
  async function seed() {
    await runGnewsImport(
      run([ok([article(), article({ content: 'cut... [99 chars]' }), article()])]).p,
    );
    return news();
  }

  it('list + detail: full body + summary, credit, attribution; no-body items hidden', async () => {
    const rows = await seed();
    const c = await person(app, 'client');
    const list = await call(app, c.token).get('/v1/legal-news');
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(2);
    const cutRow = rows.find((x) => !x.body_available)!;
    const full = rows.find((x) => x.body_available)!;
    expect(list.body.items.map((x: { id: string }) => x.id)).not.toContain(cutRow.id);
    const item = list.body.items.find((x: { id: string }) => x.id === full.id);
    expect(item).toMatchObject({
      title: full.title,
      summary: full.excerpt,
      imageUrl: full.image_url,
      sourceName: 'LiveLaw',
      sourceUrl: 'https://www.livelaw.in',
      originalUrl: full.source_url,
      category: 'court',
      bodyAvailable: true,
      attribution: 'Powered by GNews',
      credit: {
        sourceName: 'LiveLaw',
        sourceUrl: 'https://www.livelaw.in',
        originalUrl: full.source_url,
        publishedAt: full.published_at!.toISOString(),
        creditText: 'Originally published by LiveLaw',
      },
    });
    // The complete body is in the list too.
    expect(item.content).toBe(full.content_text);
    const d = await call(app, c.token).get(`/v1/legal-news/${full.id}`);
    expect(d.body).toMatchObject({ bodyAvailable: true, content: full.content_text });
    expect(d.body.summary).toBe(full.excerpt);
    // An item without the full body is not shown at all.
    expect((await call(app, c.token).get(`/v1/legal-news/${cutRow.id}`)).status).toBe(404);
    // The body is always returned, whatever the old on/off switch says.
    setShowFullContentForTests(false);
    const off = await call(app, c.token).get(`/v1/legal-news/${full.id}`);
    expect(off.body).toMatchObject({ bodyAvailable: true, content: full.content_text });
  });

  it('old NewsData items (no body) and pending ones are not shown', async () => {
    await db
      .insertInto('legal_updates')
      .values([
        {
          source_type: 'news',
          status: 'published',
          provider: 'newsdata',
          title: 'High Court news old',
          source: 'Old Paper',
          source_url: 'https://old.example/a',
          url_normalised: 'old.example/a',
          category: 'high_courts',
          published_at: new Date(Date.now() - HOUR),
        },
        {
          source_type: 'news',
          status: 'pending',
          provider: 'newsdata',
          title: 'Pending one',
          source: 'Old Paper',
          source_url: 'https://old.example/b',
          url_normalised: 'old.example/b',
          category: 'legal_news',
          published_at: new Date(),
        },
      ])
      .execute();
    const c = await person(app, 'advocate');
    const list = await call(app, c.token).get('/v1/legal-news');
    expect(list.body.items).toHaveLength(0);
  });

  it('paging, category filter, 400 / 401 / 404', async () => {
    await seed();
    const c = await person(app, 'client');
    const p1 = await call(app, c.token).get('/v1/legal-news?limit=1');
    expect(p1.body.items).toHaveLength(1);
    const p2 = await call(app, c.token).get(`/v1/legal-news?limit=1&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items).toHaveLength(1);
    expect(p2.body.items[0].id).not.toBe(p1.body.items[0].id);
    expect(
      (await call(app, c.token).get('/v1/legal-news?category=legislation')).body.items,
    ).toHaveLength(0);
    const bad = await call(app, c.token).get('/v1/legal-news?category=gossip');
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.fields[0].path).toBe('category');
    expect((await call(app, c.token).get('/v1/legal-news/not-a-uuid')).status).toBe(400);
    expect(
      (await call(app, c.token).get('/v1/legal-news/01a2cb35-2572-79bb-a5b0-ea5f34d60238')).status,
    ).toBe(404);
    expect((await call(app, '').get('/v1/legal-news')).status).toBe(401);
  });
});

describe('admin: publishers, takedown, filters, status', () => {
  it('admin news list + detail show the complete body (content, bodyAvailable)', async () => {
    await runGnewsImport(run([ok([article(), article({ content: 'cut... [99 chars]' })])]).p);
    const rows = await news();
    const full = rows.find((x) => x.body_available)!;
    const cut = rows.find((x) => !x.body_available)!;
    const mod = await signedInAdmin(app, ['moderator']);
    const st = (await import('supertest')).default;
    const auth = { Authorization: `Bearer ${mod.accessToken}` };
    const list = await st(app).get('/v1/admin/updates?sourceType=news').set(auth);
    expect(list.status).toBe(200);
    const byId = new Map(list.body.items.map((x: { id: string }) => [x.id, x]));
    expect(byId.get(full.id)).toMatchObject({ bodyAvailable: true, content: full.content_text });
    expect(byId.get(cut.id)).toMatchObject({ bodyAvailable: false, content: null });
    const one = await st(app).get(`/v1/admin/updates/${full.id}`).set(auth);
    expect(one.body).toMatchObject({ bodyAvailable: true, content: full.content_text });
  });

  it('blocking a publisher hides all its items at once and future imports skip it; unblock shows them', async () => {
    await runGnewsImport(run([ok([article(), article()])]).p);
    const mod = await signedInAdmin(app, ['moderator']);
    const c = await person(app, 'client');
    const auth = { Authorization: `Bearer ${mod.accessToken}` };
    const add = await (
      await import('supertest')
    )
      .default(app)
      .post('/v1/admin/legal-news/publishers/blocked')
      .set(auth)
      .send({ host: 'https://www.LiveLaw.in/some/page', reason: 'publisher request' });
    expect(add.status).toBe(201);
    expect(add.body).toMatchObject({ host: 'livelaw.in', hiddenItems: 2 });
    expect((await call(app, c.token).get('/v1/legal-news')).body.items).toHaveLength(0);
    expect((await call(app, c.token).get('/v1/updates?sourceType=news')).body.items).toHaveLength(
      0,
    );
    const r = await runGnewsImport(run([ok([article()])]).p);
    expect(r.dropped.blocked_publisher).toBe(1);
    const st = (await import('supertest')).default;
    const listed = await st(app).get('/v1/admin/legal-news/publishers/blocked').set(auth);
    expect(listed.body.items).toEqual([
      expect.objectContaining({ host: 'livelaw.in', reason: 'publisher request', hiddenItems: 2 }),
    ]);
    const del = await st(app)
      .delete('/v1/admin/legal-news/publishers/blocked?host=livelaw.in')
      .set(auth);
    expect(del.status).toBe(204);
    expect((await call(app, c.token).get('/v1/legal-news')).body.items).toHaveLength(2);
    expect(
      (await st(app).delete('/v1/admin/legal-news/publishers/blocked?host=livelaw.in').set(auth))
        .status,
    ).toBe(404);
    const bad = await st(app)
      .post('/v1/admin/legal-news/publishers/blocked')
      .set(auth)
      .send({ host: 'not a host' });
    expect(bad.status).toBe(400);
    const audits = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('action', 'like', 'legal_news.%')
      .execute();
    expect(audits.map((a) => a.action).sort()).toEqual([
      'legal_news.publisher_block',
      'legal_news.publisher_unblock',
    ]);
  });

  it('takedown with reason: hidden, audited, never re-imported; 409 twice, 404 unknown', async () => {
    const a = article();
    await runGnewsImport(run([ok([a])]).p);
    const [row] = await news();
    const mod = await signedInAdmin(app, ['moderator']);
    const st = (await import('supertest')).default;
    const auth = { Authorization: `Bearer ${mod.accessToken}` };
    const t = await st(app)
      .post(`/v1/admin/legal-news/${row!.id}/takedown`)
      .set(auth)
      .send({ reason: 'publisher request' });
    expect(t.status).toBe(200);
    expect(t.body).toEqual({ id: row!.id, status: 'rejected', reason: 'publisher request' });
    const c = await person(app, 'client');
    expect((await call(app, c.token).get(`/v1/legal-news/${row!.id}`)).status).toBe(404);
    expect((await runGnewsImport(run([ok([a])]).p)).kept).toBe(0);
    expect(
      (
        await st(app)
          .post(`/v1/admin/legal-news/${row!.id}/takedown`)
          .set(auth)
          .send({ reason: 'again' })
      ).status,
    ).toBe(409);
    expect(
      (
        await st(app)
          .post('/v1/admin/legal-news/01a2cb35-2572-79bb-a5b0-ea5f34d60238/takedown')
          .set(auth)
          .send({ reason: 'x' })
      ).status,
    ).toBe(404);
    const noReason = await st(app)
      .post(`/v1/admin/legal-news/${row!.id}/takedown`)
      .set(auth)
      .send({});
    expect(noReason.status).toBe(400);
    expect(noReason.body.error.details.fields[0].path).toBe('reason');
    const au = await db
      .selectFrom('audit_logs')
      .selectAll()
      .where('action', '=', 'legal_news.takedown')
      .execute();
    expect(au).toHaveLength(1);
  });

  it('filters: edit without deploy (used on the next import); status; roles 401 / 403', async () => {
    const st = (await import('supertest')).default;
    const mod = await signedInAdmin(app, ['moderator']);
    const auth = { Authorization: `Bearer ${mod.accessToken}` };
    const g = await st(app).get('/v1/admin/legal-news/filters').set(auth);
    expect(g.body.blockedWords).toContain('bollywood');
    expect(g.body.blockedWords).not.toContain('cricket');
    const put = await st(app)
      .put('/v1/admin/legal-news/filters')
      .set(auth)
      .send({ blockedWords: ['Bail'] });
    expect(put.status).toBe(200);
    expect(put.body.blockedWords).toEqual(['bail']);
    const r = await runGnewsImport(run([ok([article()])]).p);
    expect(r.dropped.blocked_word).toBe(1);
    expect((await st(app).put('/v1/admin/legal-news/filters').set(auth).send({})).status).toBe(400);
    expect(
      (await st(app).put('/v1/admin/legal-news/filters').set(auth).send({ extra: 1 })).status,
    ).toBe(400);
    const s = await st(app).get('/v1/admin/legal-news/status').set(auth);
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({
      callsPerRun: 8,
      cap: 200,
      everyHours: 2,
      showFullContent: true,
    });
    expect(JSON.stringify(s.body)).not.toContain(KEY);
    // Import: super only.
    expect((await st(app).post('/v1/admin/legal-news/import').set(auth)).status).toBe(403);
    const ver = await signedInAdmin(app, ['verifier']);
    const vAuth = { Authorization: `Bearer ${ver.accessToken}` };
    expect((await st(app).get('/v1/admin/legal-news/status').set(vAuth)).status).toBe(403);
    expect(
      (
        await st(app)
          .post('/v1/admin/legal-news/publishers/blocked')
          .set(vAuth)
          .send({ host: 'x.com' })
      ).status,
    ).toBe(403);
    expect((await st(app).get('/v1/admin/legal-news/status')).status).toBe(401);
    // An app user token is not an admin token.
    const c = await person(app, 'client');
    expect(
      (
        await st(app)
          .get('/v1/admin/legal-news/status')
          .set({ Authorization: `Bearer ${c.token}` })
      ).status,
    ).toBe(401);
    // Super with provider none: the import makes no calls.
    const sup = await signedInAdmin(app, ['super']);
    const imp = await st(app)
      .post('/v1/admin/legal-news/import')
      .set({ Authorization: `Bearer ${sup.accessToken}` });
    expect(imp.status).toBe(200);
    expect(imp.body).toMatchObject({ callsUsed: 0, fetched: 0 });
  });
});
