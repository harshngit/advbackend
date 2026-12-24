import request from 'supertest';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { bearer } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { call, person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { LEGAL_NEWS } from '../../config/legal-news.js';
import { db } from '../../db/kysely.js';
import { todayIst } from '../../lib/istDate.js';
import { isDue, latestSlot, PERIODIC_JOBS } from '../../jobs/jobs.js';
import {
  createNewsdataProvider,
  mapNewsdataArticle,
  newsdataSearchUrl,
} from '../../lib/providers/legal-news-newsdata.js';
import { legalNewsProvider, setLegalNewsProviderForTests } from '../../lib/providers/legal-news.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import { runPeriodicJob } from '../../jobs/runner.js';
import { setNewsShowImagesForTests } from './library.service.js';
import {
  NewsProviderError,
  NewsRateLimitedError,
  type LegalNewsProvider,
  type NewsItem,
} from '../../lib/providers/legal-news.types.js';
import {
  cleanText,
  creditsUsedToday,
  cutText,
  dailyCreditCap,
  guessCategory,
  normaliseUrl,
  reserveCredit,
  runNewsImport,
  setNewsAutoPublishForTests,
} from './news.import.js';

const app = createApp();
const KEY = 'test-newsdata-key-0123456789abcdef';
/** 2 h ago, whole seconds (items older than LEGAL_NEWS.maxAgeHours are skipped). */
const RECENT_AT = new Date(Math.floor((Date.now() - 2 * 3600_000) / 1000) * 1000);
const RECENT = RECENT_AT.toISOString().replace('.000Z', 'Z');

const item = (n: number, over: Partial<NewsItem> = {}): NewsItem => ({
  providerId: `pid-${n}`,
  title: `Bombay High Court grants bail in case ${n}`,
  description: `<p>Short description ${n} &amp; more.</p>`,
  publisher: 'Example News',
  publishedAt: RECENT,
  url: `https://www.example.com/news/${n}?utm_source=x`,
  imageUrl: `https://img.example.com/${n}.jpg`,
  language: 'english',
  duplicate: false,
  ...over,
});

/** A fake provider: one answer per call, in order; records each query. */
function fake(answers: (NewsItem[] | Error)[]): LegalNewsProvider & { calls: string[] } {
  const calls: string[] = [];
  let i = 0;
  return {
    name: 'newsdata',
    calls,
    async search(q: string) {
      calls.push(q);
      const a = answers[Math.min(i, answers.length - 1)] ?? [];
      i += 1;
      if (a instanceof Error) throw a;
      return { items: a, totalResults: a.length };
    },
  };
}

const newsRows = () =>
  db.selectFrom('legal_updates').selectAll().where('source_type', '=', 'news').execute();

beforeEach(async () => {
  await resetState();
  // The review tests below use the moderator flow (LEGAL_NEWS_AUTO_PUBLISH=false).
  setNewsAutoPublishForTests(false);
});
afterEach(() => {
  setLegalNewsProviderForTests(null);
  setNewsAutoPublishForTests(null);
});

describe('legal news: auto-publish (default)', () => {
  it('LEGAL_NEWS_AUTO_PUBLISH defaults to true: imported news is visible to users at once', async () => {
    setNewsAutoPublishForTests(null);
    await runNewsImport(fake([[item(1), item(2)], [], [], [], []]));
    const rows = await newsRows();
    expect(rows.map((r) => r.status)).toEqual(['published', 'published']);
    const c = await person(app, 'client');
    const list = await call(app, c.token).get('/v1/updates');
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(2);
    expect(list.body.items[0]).toMatchObject({
      sourceType: 'news',
      attribution: 'Powered by NewsData.io',
    });
    expect((await call(app, c.token).get('/v1/updates/home')).body.items).toHaveLength(2);
    expect((await call(app, c.token).get(`/v1/updates/${rows[0]!.id}`)).status).toBe(200);
  });

  it('a moderator can still hide an auto-published item (unpublish → pending, not re-imported)', async () => {
    setNewsAutoPublishForTests(null);
    const p = fake([[item(1)], [], [], [], []]);
    await runNewsImport(p);
    const [row] = await newsRows();
    const mod = await signedInAdmin(app, ['moderator'], 'Mod');
    const back = await request(app)
      .post(`/v1/admin/updates/${row!.id}/unpublish`)
      .set(bearer(mod.accessToken));
    expect(back.body.status).toBe('pending');
    await runNewsImport(fake([[item(1)], [], [], [], []]));
    const c = await person(app, 'client');
    expect((await call(app, c.token).get('/v1/updates')).body.items).toHaveLength(0);
  });
});

describe('legal news: NewsData client (Module 20c)', () => {
  it('maps the v2 shape, accepts v1 names, drops content and AI fields, rejects incomplete items', () => {
    const v2 = mapNewsdataArticle({
      id: 'abc',
      title: 'T',
      meta_description: 'D',
      content: 'FULL ARTICLE TEXT',
      url: 'https://x.in/a',
      published_at: '2026-12-21T08:00:00Z',
      media: { image_url: 'https://x.in/i.jpg' },
      source: { name: 'X News' },
      ai: { summary: 'AI SUMMARY' },
      language: 'english',
      duplicate: false,
    });
    expect(v2).toEqual({
      providerId: 'abc',
      title: 'T',
      description: 'D',
      publisher: 'X News',
      publishedAt: '2026-12-21T08:00:00Z',
      url: 'https://x.in/a',
      imageUrl: 'https://x.in/i.jpg',
      language: 'english',
      duplicate: false,
    });
    expect(JSON.stringify(v2)).not.toMatch(/FULL ARTICLE|AI SUMMARY/);
    const v1 = mapNewsdataArticle({
      article_id: 'old',
      title: 'T1',
      description: 'D1',
      link: 'https://y.in/b',
      pubDate: '2026-12-21 08:00:00',
      image_url: null,
      source_name: 'Y',
      duplicate: true,
    });
    expect(v1).toMatchObject({ providerId: 'old', url: 'https://y.in/b', publisher: 'Y' });
    expect(v1?.duplicate).toBe(true);
    expect(mapNewsdataArticle({ id: 'x', title: 'no link' })).toBeNull();
    expect(mapNewsdataArticle(null)).toBeNull();
  });

  it('sends the key only in a header, free-plan params only; 429 → rate limited; errors never carry the key', async () => {
    const url = newsdataSearchUrl('"Supreme Court" India');
    expect(url).toMatch(/^https:\/\/newsdata\.io\/api\/2\/news\?/);
    // free plan: q + country + language only (content / timeframe / size / remove_duplicate → paid or unneeded)
    expect([...new URL(url).searchParams.keys()].sort()).toEqual(['country', 'language', 'q']);
    expect(url).toContain('country=in');
    expect(url).not.toContain(KEY);
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const ok = createNewsdataProvider({
      apiKey: KEY,
      fetch: (async (u: string, init: RequestInit) => {
        seen.push({ url: u, headers: init.headers as Record<string, string> });
        return new Response(
          JSON.stringify({
            status: 'success',
            total_results: 1,
            results: [{ id: '1', title: 'A', url: 'https://a.in/1' }],
            next_page: null,
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    const res = await ok.search('q');
    expect(res.items).toHaveLength(1);
    expect(res.totalResults).toBe(1);
    expect(seen[0]!.headers['X-ACCESS-KEY']).toBe(KEY);
    expect(seen[0]!.url).not.toContain(KEY);

    const limited = createNewsdataProvider({
      apiKey: KEY,
      fetch: (async () =>
        new Response(
          JSON.stringify({ status: 'error', results: { code: 'RateLimitExceeded', message: 'x' } }),
          { status: 429 },
        )) as typeof fetch,
    });
    await expect(limited.search('q')).rejects.toBeInstanceOf(NewsRateLimitedError);

    const unauthorised = createNewsdataProvider({
      apiKey: KEY,
      fetch: (async () =>
        new Response(
          JSON.stringify({ status: 'error', results: { code: 'Unauthorized', message: KEY } }),
          { status: 401 },
        )) as typeof fetch,
    });
    const err = await unauthorised.search('q').catch((e: unknown) => e as NewsProviderError);
    expect(err).toBeInstanceOf(NewsProviderError);
    expect((err as Error).message).not.toContain(KEY);
    expect((err as NewsProviderError).status).toBe(401);
  });

  it('provider none by default (no key, no provider): makes no calls', async () => {
    expect(legalNewsProvider().name).toBe('none');
    const report = await runNewsImport();
    expect(report).toMatchObject({ provider: 'none', creditsUsed: 0, inserted: 0 });
    expect(await creditsUsedToday()).toBe(0);
    const job = PERIODIC_JOBS.find((j) => j.name === 'legal_news.import')!;
    expect(job.enabled).toBe(false);
    expect(job.destructive).toBe(false);
  });
});

describe('legal news: cleaning', () => {
  it('cleans text, cuts at a word, normalises links, guesses categories', () => {
    expect(cleanText('<b>Bail</b> &amp; parole\n\t granted ')).toBe('Bail & parole granted');
    const long = `${'word '.repeat(100)}end`;
    const cut = cutText(long, 300);
    expect(cut.length).toBeLessThanOrEqual(300);
    expect(cut.endsWith('…')).toBe(true);
    expect(cutText('short', 300)).toBe('short');
    expect(normaliseUrl('https://WWW.Example.com/a/b/?utm_source=x&b=2&a=1#top')).toBe(
      'https://example.com/a/b?a=1&b=2',
    );
    expect(normaliseUrl('http://example.com/a?fbclid=1')).toBe('https://example.com/a');
    expect(normaliseUrl('ftp://example.com/a')).toBeNull();
    expect(normaliseUrl('not a url')).toBeNull();
    const s = LEGAL_NEWS.searches[3]!; // maharashtra → legal_news
    expect(guessCategory('Supreme Court stays order', s)).toBe('supreme_court');
    expect(guessCategory('Delhi High Court on bail', s)).toBe('high_courts');
    expect(guessCategory('Parliament passes amendment', s)).toBe('amendments');
    expect(guessCategory('Lawyers protest in Pune', s)).toBe('legal_news');
    // 5 searches (≈40 credits/day at 8 runs); Maharashtra uses exact phrases
    expect(LEGAL_NEWS.searches.map((x) => x.key)).toEqual([
      'supreme_court',
      'bombay_hc',
      'amendment',
      'maharashtra',
      'judgment',
    ]);
    expect(s.q).toBe('"Maharashtra court" OR "Bombay High Court order"');
  });
});

describe('legal news: import job', () => {
  it('imports as pending news with no body; dedupes by provider id and by normalised link', async () => {
    const p = fake([
      [item(1), item(2)],
      // same provider id as 1, and the same article as 2 under another id / tracking params
      [item(1), item(99, { url: 'https://example.com/news/2?fbclid=zz' })],
      [item(3, { duplicate: true }), item(4, { url: 'http://example.com/insecure' })],
      [item(5, { language: 'hindi' })],
      // older than LEGAL_NEWS.maxAgeHours (no timeframe filter on the free plan)
      [item(6, { publishedAt: '2026-01-01T00:00:00Z' })],
    ]);
    const report = await runNewsImport(p);
    expect(p.calls).toHaveLength(LEGAL_NEWS.searches.length);
    expect(report).toMatchObject({
      creditsUsed: 5,
      creditsToday: 5,
      cap: dailyCreditCap(),
      fetched: 8,
      inserted: 2,
      duplicates: 2,
      skipped: 4,
      capReached: false,
    });
    const rows = await newsRows();
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r).toMatchObject({
        status: 'pending',
        source_type: 'news',
        provider: 'newsdata',
        body_md: null,
        source: 'Example News',
        matched_search: 'supreme_court',
        category: 'high_courts',
      });
      expect(r.excerpt).toMatch(/^Short description \d & more\.$/);
      expect(r.url_normalised).toMatch(/^https:\/\/example\.com\/news\/\d$/);
      expect(r.image_url).toMatch(/^https:\/\/img\.example\.com\//);
    }
  });

  it('the database refuses a news row with a body and an editorial row without one', async () => {
    await expect(
      db
        .insertInto('legal_updates')
        .values({
          source_type: 'news',
          status: 'pending',
          provider: 'newsdata',
          title: 't',
          category: 'legal_news',
          source: 's',
          source_url: 'https://a.in/x',
          url_normalised: 'https://a.in/x',
          body_md: 'full text',
        })
        .execute(),
    ).rejects.toThrow(/legal_updates_shape_check/);
    await expect(
      db
        .insertInto('legal_updates')
        .values({ title: 't', category: 'other', source: 's', body_md: null })
        .execute(),
    ).rejects.toThrow(/legal_updates_shape_check/);
    await expect(
      db
        .insertInto('legal_updates')
        .values({ title: 't', category: 'other', source: 's', body_md: 'x', status: 'pending' })
        .execute(),
    ).rejects.toThrow(/legal_updates_shape_check/);
  });

  it('daily cap: stops at the cap, counts every call, resets on the next India day', async () => {
    const cap = dailyCreditCap();
    expect(cap).toBe(150);
    await db
      .insertInto('legal_news_credit_days')
      .values({ day: todayIst(), credits_used: cap - 2 })
      .execute();
    const p = fake([[item(1)], [item(2)], [item(3)]]);
    const report = await runNewsImport(p);
    expect(p.calls).toHaveLength(2);
    expect(report).toMatchObject({ creditsUsed: 2, creditsToday: cap, capReached: true });
    expect(await reserveCredit()).toBe(false);
    expect(await creditsUsedToday()).toBe(cap);
    // the next India day has its own counter
    const tomorrow = Date.now() + 24 * 3600_000;
    expect(await reserveCredit(tomorrow)).toBe(true);
    expect(await creditsUsedToday(tomorrow)).toBe(1);
    expect(await creditsUsedToday()).toBe(cap);
  });

  it('retries a server error once (both attempts count); a 4xx is not retried; 429 stops the run', async () => {
    const p = fake([
      new NewsProviderError(503, null),
      [item(1)],
      new NewsProviderError(400, 'UnsupportedParameter'),
      new NewsRateLimitedError(),
      [item(9)],
    ]);
    const report = await runNewsImport(p);
    // search 1: 503 then ok (2 credits); search 2: 400 (1 credit); search 3: 429 → stop (1 credit)
    expect(p.calls).toHaveLength(4);
    expect(report).toMatchObject({
      creditsUsed: 4,
      creditsToday: 4,
      inserted: 1,
      failedSearches: 1,
      rateLimited: true,
    });
    expect(report.bySearch).toMatchObject({
      supreme_court: { status: 'ok', inserted: 1 },
      bombay_hc: { status: 'failed' },
      amendment: { status: 'rate_limited' },
    });
  });

  it('pending news is invisible to users (list, home, detail, bookmark)', async () => {
    await runNewsImport(fake([[item(1)], [], [], [], []]));
    const [row] = await newsRows();
    const c = await person(app, 'client');
    const list = await call(app, c.token).get('/v1/updates');
    expect(list.body.items).toHaveLength(0);
    expect((await call(app, c.token).get('/v1/updates/home')).body.items).toHaveLength(0);
    expect((await call(app, c.token).get(`/v1/updates/${row!.id}`)).status).toBe(404);
    const add = await call(app, c.token).post('/v1/bookmarks', {
      targetType: 'legal_update',
      targetId: row!.id,
    });
    expect(add.status).toBe(404);
  });

  it('schedule: every 3rd India hour at :10', async () => {
    const job = PERIODIC_JOBS.find((j) => j.name === 'legal_news.import')!;
    // 2027-01-10T19:00Z = 00:30 IST → latest slot 00:10 IST = 18:40Z
    expect(latestSlot(job.schedule, new Date('2027-01-10T19:00:00Z')).toISOString()).toBe(
      '2027-01-10T18:40:00.000Z',
    );
    // 02:55 IST → still the 00:10 slot
    expect(latestSlot(job.schedule, new Date('2027-01-10T21:25:00Z')).toISOString()).toBe(
      '2027-01-10T18:40:00.000Z',
    );
    // 03:15 IST → 03:10 IST = 21:40Z
    expect(latestSlot(job.schedule, new Date('2027-01-10T21:45:00Z')).toISOString()).toBe(
      '2027-01-10T21:40:00.000Z',
    );
    expect(isDue({ ...job, enabled: true }, new Date('2027-01-10T21:45:00Z'), null)).toBe(true);
    expect(
      isDue(
        { ...job, enabled: true },
        new Date('2027-01-10T21:45:00Z'),
        new Date('2027-01-10T21:41:00Z'),
      ),
    ).toBe(false);
    // plain hourly schedules are unchanged
    expect(
      latestSlot({ kind: 'hourly', minute: 15 }, new Date('2027-01-10T10:05:00Z')).toISOString(),
    ).toBe('2027-01-10T09:15:00.000Z');
    await sql`select 1`.execute(db);
  });
});

describe('legal news: review and app fields (20c-2)', () => {
  type Admin = Awaited<ReturnType<typeof signedInAdmin>>;
  const adm = (who: Admin) => ({
    get: (p: string) => request(app).get(p).set(bearer(who.accessToken)),
    post: (p: string, b: object = {}) => request(app).post(p).set(bearer(who.accessToken)).send(b),
    patch: (p: string, b: object) => request(app).patch(p).set(bearer(who.accessToken)).send(b),
  });
  async function imported(n = 3) {
    const items = Array.from({ length: n }, (_, i) => item(i + 1));
    await runNewsImport(fake([items, [], [], [], []]));
    const rows = await newsRows();
    return rows.map((r) => r.id).sort();
  }
  afterEach(() => {
    setNewsShowImagesForTests(null);
    setPushProviderForTests(null);
  });

  it('review queue → approve (category change) → visible to everyone with publisher, link, image, attribution', async () => {
    const [id] = await imported(1);
    const mod = await signedInAdmin(app, ['moderator'], 'Mod');
    const queue = await adm(mod).get('/v1/admin/updates?sourceType=news&status=pending');
    expect(queue.status).toBe(200);
    expect(queue.body.items).toHaveLength(1);
    expect(queue.body.items[0]).toMatchObject({
      id,
      sourceType: 'news',
      status: 'pending',
      bodyMd: null,
      publisher: 'Example News',
      matchedSearch: 'supreme_court',
      attribution: 'Powered by NewsData.io',
    });
    expect((await adm(mod).get('/v1/admin/updates?sourceType=editorial')).body.items).toHaveLength(
      0,
    );
    const ok = await adm(mod).post(`/v1/admin/updates/${id}/approve`, { category: 'legal_news' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ status: 'published', category: 'legal_news' });
    expect(ok.body.reviewedAt).toBeTruthy();
    expect((await adm(mod).post(`/v1/admin/updates/${id}/approve`)).status).toBe(409);
    const c = await person(app, 'client');
    const a = await person(app, 'advocate');
    for (const who of [c, a]) {
      const list = await call(app, who.token).get('/v1/updates');
      expect(list.body.items).toHaveLength(1);
      expect(list.body.items[0]).toMatchObject({
        id,
        sourceType: 'news',
        publisher: 'Example News',
        source: 'Example News',
        originalUrl: 'https://www.example.com/news/1?utm_source=x',
        imageUrl: 'https://img.example.com/1.jpg',
        attribution: 'Powered by NewsData.io',
        category: 'legal_news',
        publishedAt: RECENT_AT.toISOString(),
      });
      const detail = await call(app, who.token).get(`/v1/updates/${id}`);
      expect(detail.status).toBe(200);
      expect(detail.body.bodyMd).toBeNull();
      expect(
        (await call(app, who.token).get('/v1/updates?category=legal_news')).body.items,
      ).toHaveLength(1);
      expect((await call(app, who.token).get('/v1/updates?q=Bombay')).body.items).toHaveLength(1);
    }
    const save = await call(app, c.token).post('/v1/bookmarks', {
      targetType: 'legal_update',
      targetId: id,
    });
    expect(save.status).toBeLessThan(300);
    const audit = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('target_id', '=', id!)
      .execute();
    expect(audit.map((x) => x.action)).toContain('legal_news.approve');
  });

  it('images off → imageUrl null in the app (admin still sees the link); editorial has no attribution', async () => {
    const [id] = await imported(1);
    const mod = await signedInAdmin(app, ['moderator'], 'Mod');
    await adm(mod).post(`/v1/admin/updates/${id}/approve`);
    const c = await person(app, 'client');
    setNewsShowImagesForTests(false);
    const card = (await call(app, c.token).get('/v1/updates')).body.items[0];
    expect(card.imageUrl).toBeNull();
    expect((await call(app, c.token).get(`/v1/updates/${id}`)).body.imageUrl).toBeNull();
    expect((await adm(mod).get(`/v1/admin/updates/${id}`)).body.imageUrl).toBe(
      'https://img.example.com/1.jpg',
    );
    setNewsShowImagesForTests(true);
    expect((await call(app, c.token).get('/v1/updates')).body.items[0].imageUrl).toBe(
      'https://img.example.com/1.jpg',
    );
    const d = await adm(mod).post('/v1/admin/updates', {
      title: 'Our own update',
      category: 'other',
      excerpt: 'Ours.',
      bodyMd: 'Text.',
    });
    await adm(mod).post(`/v1/admin/updates/${d.body.id}/publish`, {
      originalContent: true,
      notify: false,
    });
    const mine = (await call(app, c.token).get(`/v1/updates/${d.body.id}`)).body;
    expect(mine).toMatchObject({
      sourceType: 'editorial',
      attribution: null,
      imageUrl: null,
      bodyMd: 'Text.',
    });
  });

  it('reject, bulk approve / reject with skips; rejected never visible; super allowed, verifier 403, app 401', async () => {
    const ids = await imported(4);
    const mod = await signedInAdmin(app, ['moderator'], 'Mod');
    const sup = await signedInAdmin(app, ['super'], 'Sup');
    const ver = await signedInAdmin(app, ['verifier'], 'Ver');
    const rej = await adm(mod).post(`/v1/admin/updates/${ids[0]}/reject`, {
      reason: 'Not legal news',
    });
    expect(rej.status).toBe(200);
    expect(rej.body).toMatchObject({ status: 'rejected', rejectReason: 'Not legal news' });
    const unknown = '00000000-0000-7000-8000-000000000000';
    const bulk = await adm(sup).post('/v1/admin/updates/approve-bulk', {
      ids: [ids[0], ids[1], ids[2], unknown],
    });
    expect(bulk.status).toBe(200);
    expect(bulk.body.done.sort()).toEqual([ids[1], ids[2]].sort());
    expect(bulk.body.skipped).toEqual(
      expect.arrayContaining([
        { id: ids[0], reason: 'not_pending' },
        { id: unknown, reason: 'not_found' },
      ]),
    );
    const rb = await adm(mod).post('/v1/admin/updates/reject-bulk', {
      ids: [ids[3]],
      reason: 'Off topic',
    });
    expect(rb.body.done).toEqual([ids[3]]);
    const c = await person(app, 'client');
    const visible = (await call(app, c.token).get('/v1/updates')).body.items.map(
      (x: { id: string }) => x.id,
    );
    expect(visible.sort()).toEqual([ids[1], ids[2]].sort());
    expect((await call(app, c.token).get(`/v1/updates/${ids[0]}`)).status).toBe(404);
    // roles
    expect((await adm(ver).post(`/v1/admin/updates/${ids[1]}/approve`)).status).toBe(403);
    // 20d: a verifier may list (their own blogs), but never sees news.
    const verList = await adm(ver).get('/v1/admin/updates?sourceType=news');
    expect(verList.status).toBe(200);
    expect(verList.body.items).toEqual([]);
    expect(
      (
        await request(app)
          .post('/v1/admin/updates/approve-bulk')
          .send({ ids: [ids[1]] })
      ).status,
    ).toBe(401);
    expect(
      (await request(app).post(`/v1/admin/updates/${ids[1]}/approve`).set(bearer(c.token)).send({}))
        .status,
    ).toBe(401);
    // validation
    const dup = await adm(mod).post('/v1/admin/updates/approve-bulk', { ids: [ids[1], ids[1]] });
    expect(dup.status).toBe(400);
    expect((await adm(mod).post('/v1/admin/updates/approve-bulk', { ids: [] })).status).toBe(400);
    expect((await adm(mod).post(`/v1/admin/updates/${unknown}/approve`)).status).toBe(404);
  });

  it('news: never editable (20d), publish refused, unpublish → back to pending; editorial approve → 404', async () => {
    const [id] = await imported(1);
    const mod = await signedInAdmin(app, ['moderator'], 'Mod');
    const ro = await adm(mod).patch(`/v1/admin/updates/${id}`, { version: 1, title: 'Changed' });
    expect(ro.status).toBe(422);
    expect(ro.body.error.code).toBe('NEWS_FIELD_READ_ONLY');
    const noEdit = await adm(mod).patch(`/v1/admin/updates/${id}`, {
      version: 1,
      category: 'supreme_court',
      court: 'Supreme Court of India',
    });
    expect(noEdit.status).toBe(422);
    expect(noEdit.body.error.code).toBe('NEWS_FIELD_READ_ONLY');
    const pub = await adm(mod).post(`/v1/admin/updates/${id}/publish`, {
      originalContent: true,
      notify: true,
    });
    expect(pub.status).toBe(422);
    expect(pub.body.error.code).toBe('NEWS_USE_APPROVE');
    await adm(mod).post(`/v1/admin/updates/${id}/approve`);
    const back = await adm(mod).post(`/v1/admin/updates/${id}/unpublish`);
    expect(back.body.status).toBe('pending');
    const d = await adm(mod).post('/v1/admin/updates', {
      title: 'Editorial',
      category: 'other',
      excerpt: 'x',
      bodyMd: 'y',
    });
    expect((await adm(mod).post(`/v1/admin/updates/${d.body.id}/approve`)).status).toBe(404);
  });

  it('approving news never sends the update push (even to users who turned it on)', async () => {
    const pushes: unknown[] = [];
    setPushProviderForTests({
      name: 'log',
      send: async (m: unknown) => {
        pushes.push(m);
        return { ok: true, messageId: 'x' };
      },
    } as never);
    const c = await person(app, 'client');
    await call(app, c.token).put('/v1/notifications/prefs', {
      items: [{ type: 'updates.new', push: true }],
    });
    const ids = await imported(2);
    const mod = await signedInAdmin(app, ['moderator'], 'Mod');
    await adm(mod).post(`/v1/admin/updates/${ids[0]}/approve`);
    await adm(mod).post('/v1/admin/updates/approve-bulk', { ids: [ids[1]] });
    const n = await db
      .selectFrom('notifications')
      .select('id')
      .where('type', '=', 'updates.new')
      .execute();
    expect(n).toHaveLength(0);
    expect(pushes).toHaveLength(0);
  });

  it('purge: report mode counts only; delete mode removes rejected > 30 d and pending > 14 d', async () => {
    const ids = await imported(4);
    const mod = await signedInAdmin(app, ['moderator'], 'Mod');
    await adm(mod).post(`/v1/admin/updates/${ids[0]}/reject`);
    await adm(mod).post(`/v1/admin/updates/${ids[1]}/reject`);
    await db
      .updateTable('legal_updates')
      .set({ reviewed_at: sql<Date>`now() - interval '31 days'` })
      .where('id', '=', ids[0]!)
      .execute();
    await db
      .updateTable('legal_updates')
      .set({ imported_at: sql<Date>`now() - interval '15 days'` })
      .where('id', '=', ids[2]!)
      .execute();
    const job = PERIODIC_JOBS.find((j) => j.name === 'purge.legal_news')!;
    expect(job.destructive).toBe(true);
    const report = await job.run('report');
    expect(report).toEqual({ wouldDeleteRejected: 1, wouldDeletePending: 1 });
    expect(await newsRows()).toHaveLength(4);
    const ran = await runPeriodicJob(job);
    expect(ran.ran).toBe(true);
    expect(await newsRows()).toHaveLength(4); // PURGE_MODE is report in tests
    const del = await job.run('delete');
    expect(del).toEqual({ deletedRejected: 1, deletedPending: 1 });
    const left = (await newsRows()).map((r) => r.id).sort();
    expect(left).toEqual([ids[1], ids[3]].sort());
  });
});
