import { constants as cryptoConstants } from 'node:crypto';
import https from 'node:https';
import { Router, type Request, type Response } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { COURT_WEBSITES, isOfficialHost, type CourtWebsite } from '../../config/court-websites.js';
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import { asyncHandler, sendList, sendResource } from '../../lib/http.js';
import { logger } from '../../lib/logger.js';
import { allowAdmin, authenticateAdmin, requireAdmin } from '../../middleware/adminAuth.js';
import { validate } from '../../middleware/validate.js';
import { insertAudit } from '../audit/audit.repo.js';

/**
 * Module 17-4b: finds live-stream links on the official websites of the Supreme Court and the High
 * Courts (no eCourtsIndia calls, ₹0). Polite: robots.txt respected, one request every 3 s per
 * host, timeout 15 s, no login / captcha, LINKS only (a stream page's body is never read unless it
 * is an official listing page). A link is kept only when it was found on the court's official page
 * (source_page_url) and its final URL is on gov.in / nic.in / YouTube or on the same host as the
 * link on the official page. Weekly: new links added, changed ones updated, a link that fails two
 * checks in a row → broken. Admin-added links (17-4) are never touched.
 */
export const USER_AGENT = 'Advo360-LinkCheck (+https://advsos360.com)';
export const streamTiming = { gapMs: 3000, timeoutMs: 15_000, concurrency: 6 };
const LIVE_RE = /live[\s_-]*(?:stream|streaming|telecast|proceeding)|लाइव/i;
const ROOM_RE = /\b(?:court|bench|hall)\s*(?:room\s*)?(?:no\.?\s*)?\d+/i;
const YOUTUBE = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be']);
const MAX_LINKS_PER_PAGE = 5;
const MAX_LISTING_LINKS = 30;
export const BROKEN_AFTER = 2;
/** Not a stream: rules / notices / one-off events / documents. */
const NOISE_RE =
  /\b(?:rules?|notice|notification|invitation|reference|ceremony|farewell|obituary|swearing|oath|download|gazette|inaugura\w*|flag|guidelines?|sop|circular)\b/i;
const DOC_RE = /\.(?:pdf|docx?|xlsx?|jpe?g|png|zip)(?:$|[?#])/i;
const MAX_TITLE_FOR_STREAM = 80;
/** Listing pages of a High Court also show its district courts' channels (e.g. Gujarat). */
const DISTRICT_RE = /\b(?:district|sessions|city civil)\b/i;
/** A YouTube channel (the court's stream page), not a single past video / event. */
const youtubeChannel = (url: string) =>
  /^\/(?:@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)/.test(new URL(url).pathname);
/** Why a found link is not a stream link, or null when it may be one. */
export function noiseReason(text: string, href: string, finalUrl = href): string | null {
  if (DOC_RE.test(href) || DOC_RE.test(finalUrl)) return 'a document, not a stream';
  if (NOISE_RE.test(text)) return 'a notice / rules / one-off event';
  if (DISTRICT_RE.test(text)) return 'a district court stream, not this court';
  if (text.length > MAX_TITLE_FOR_STREAM) return 'a notice (long title)';
  if (YOUTUBE.has(new URL(finalUrl).hostname.toLowerCase()) && !youtubeChannel(finalUrl)) {
    return 'a single YouTube video, not a channel';
  }
  return null;
}

// --- HTTP (replaceable in tests) -----------------------------------------------------------------
export interface Fetched {
  status: number;
  /** Final URL after redirects. */
  url: string;
  contentType: string;
  /** Only when readBody was asked for and the answer is HTML. */
  text: string | null;
}
type Fetcher = (url: string, readBody: boolean) => Promise<Fetched>;

/**
 * Some court servers still use old TLS renegotiation, which Node refuses by default (e.g.
 * bombayhighcourt.gov.in). Only for that exact error we retry with legacy renegotiation allowed;
 * certificates are still verified (a broken chain is never accepted).
 */
const legacyAgent = new https.Agent({
  secureOptions: cryptoConstants.SSL_OP_LEGACY_SERVER_CONNECT,
  keepAlive: false,
});
function legacyFetch(url: string, readBody: boolean, hops = 0): Promise<Fetched> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.get(
      u,
      {
        agent: legacyAgent,
        headers: { 'user-agent': USER_AGENT, accept: 'text/html,*/*;q=0.5' },
        timeout: streamTiming.timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const loc = res.headers.location;
        if (status >= 300 && status < 400 && loc && hops < 5) {
          res.resume();
          const next = new URL(loc, u);
          // Old servers bounce through http:// (bombayhighcourt.gov.in → http://…/bhc/): stay on https.
          if (next.protocol === 'http:' && next.hostname === u.hostname) next.protocol = 'https:';
          if (next.protocol !== 'https:') {
            resolve({ status, url: next.toString(), contentType: '', text: null });
            return;
          }
          legacyFetch(next.toString(), readBody, hops + 1).then(resolve, reject);
          return;
        }
        const contentType = String(res.headers['content-type'] ?? '');
        if (!readBody || !/html|text\/plain/i.test(contentType)) {
          res.destroy();
          resolve({ status, url: u.toString(), contentType, text: null });
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size <= 2_000_000) chunks.push(c);
        });
        res.on('end', () =>
          resolve({
            status,
            url: u.toString(),
            contentType,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

const realFetch: Fetcher = async (url, readBody) => {
  let res: globalThis.Response;
  try {
    res = await fetch(url, {
      redirect: 'follow',
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,*/*;q=0.5' },
      signal: AbortSignal.timeout(streamTiming.timeoutMs),
    });
  } catch (err) {
    const code = (err as { cause?: { code?: string } }).cause?.code;
    if (code === 'ERR_SSL_UNSAFE_LEGACY_RENEGOTIATION_DISABLED') return legacyFetch(url, readBody);
    throw err;
  }
  const contentType = res.headers.get('content-type') ?? '';
  let text: string | null = null;
  if (readBody && /html|text\/plain/i.test(contentType)) {
    text = (await res.text()).slice(0, 2_000_000);
  } else {
    await res.body?.cancel().catch(() => undefined);
  }
  return { status: res.status, url: res.url || url, contentType, text };
};
let fetcher: Fetcher = realFetch;
export function setStreamFetcherForTests(f: Fetcher | null): void {
  fetcher = f ?? realFetch;
}

/** Per-run state: robots rules per origin and the last request time per host. */
class Session {
  private robots = new Map<string, { allow: string[]; disallow: string[] } | null>();
  private last = new Map<string, number>();
  requests = 0;

  private async wait(host: string) {
    const prev = this.last.get(host) ?? 0;
    const delay = prev + streamTiming.gapMs - Date.now();
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    this.last.set(host, Date.now());
  }

  private async raw(url: string, readBody: boolean): Promise<Fetched> {
    const u = new URL(url);
    await this.wait(u.hostname);
    this.requests += 1;
    return fetcher(u.toString(), readBody);
  }

  async allowed(url: string): Promise<boolean> {
    const u = new URL(url);
    if (!this.robots.has(u.origin)) {
      let rules: { allow: string[]; disallow: string[] } | null = null;
      try {
        const r = await this.raw(`${u.origin}/robots.txt`, true);
        if (r.status === 200 && r.text) rules = parseRobots(r.text);
      } catch {
        rules = null; // no robots.txt reachable → allowed
      }
      this.robots.set(u.origin, rules);
    }
    const rules = this.robots.get(u.origin);
    if (!rules) return true;
    const path = u.pathname + u.search;
    const longest = (list: string[]) =>
      Math.max(-1, ...list.filter((p) => p && path.startsWith(p)).map((p) => p.length));
    return longest(rules.allow) >= longest(rules.disallow);
  }

  /** null = robots.txt says no. */
  async get(url: string, readBody: boolean): Promise<Fetched | null> {
    if (!(await this.allowed(url))) return null;
    return this.raw(url, readBody);
  }
}

/** The rules for us: the group naming Advo360, else the "*" group. */
export function parseRobots(text: string): { allow: string[]; disallow: string[] } {
  const groups: { agents: string[]; allow: string[]; disallow: string[] }[] = [];
  let cur: (typeof groups)[number] | null = null;
  let lastWasAgent = false;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z-]+)\s*:\s*(.*?)\s*(?:#.*)?$/.exec(line);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const val = m[2]!;
    if (key === 'user-agent') {
      if (!cur || !lastWasAgent) {
        cur = { agents: [], allow: [], disallow: [] };
        groups.push(cur);
      }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!cur) continue;
    if (key === 'disallow' && val) cur.disallow.push(val);
    if (key === 'allow' && val) cur.allow.push(val);
  }
  const ours = groups.find((g) => g.agents.some((a) => a.includes('advo360')));
  const any = groups.find((g) => g.agents.includes('*'));
  const g = ours ?? any;
  return { allow: g?.allow ?? [], disallow: g?.disallow ?? [] };
}

// --- HTML ----------------------------------------------------------------------------------------
const decode = (s: string) =>
  s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)));
const attr = (attrs: string, name: string) => {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs);
  return m ? decode(m[1] ?? m[2] ?? m[3] ?? '').trim() : null;
};

export interface PageLink {
  href: string;
  text: string;
}
/** Every <a href> of a page: absolute URL + visible text (title / img alt when there is none). */
export function pageLinks(html: string, base: string): PageLink[] {
  const out: PageLink[] = [];
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const href = attr(m[1]!, 'href');
    if (!href || /^(?:#|javascript:|mailto:|tel:)/i.test(href)) continue;
    let abs: string;
    try {
      abs = new URL(href, base).toString();
    } catch {
      continue;
    }
    const inner = m[2]!;
    const alt = [...inner.matchAll(/\balt\s*=\s*["']([^"']*)["']/gi)].map((a) => a[1]).join(' ');
    const text = decode(inner.replace(/<[^>]*>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
    const parts = [text, attr(m[1]!, 'title'), alt].filter((x): x is string => !!x);
    const label = [...new Set(parts.map((x) => x.trim()))].join(' ').trim();
    out.push({ href: abs, text: label.slice(0, 200) });
  }
  return out;
}
const isLive = (l: PageLink) => LIVE_RE.test(l.text);
const isYoutube = (url: string) => {
  try {
    return YOUTUBE.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
};

// --- Discovery -----------------------------------------------------------------------------------
export interface FoundLink {
  title: string;
  href: string;
  url: string;
  platform: 'website' | 'youtube';
  sourcePageUrl: string;
}
export interface CourtResult {
  status: 'found' | 'not_found' | 'blocked' | 'error' | 'skipped';
  links: FoundLink[];
  /** Links on the official page that failed their check (href → reason). */
  failed: { href: string; reason: string }[];
  rejected: { href: string; reason: string }[];
  /** On the official page but not a stream (removed when stored before). */
  filtered: string[];
  error: string | null;
}

const titleOf = (t: string, fallback: string) => (t || fallback).replace(/\s+/g, ' ').slice(0, 120);

/** Where an official link leads, or why it is refused. */
async function resolve(
  s: Session,
  link: PageLink,
  sourcePageUrl: string,
): Promise<
  { ok: true; final: Fetched; link: FoundLink } | { ok: false; reason: string; failed: boolean }
> {
  let r: Fetched | null;
  try {
    // The body is read only on official hosts (a possible listing page), never on a stream site.
    r = await s.get(link.href, isOfficialHost(new URL(link.href).hostname));
  } catch (err) {
    return { ok: false, reason: `unreachable: ${(err as Error).name}`, failed: true };
  }
  if (!r) return { ok: false, reason: 'robots.txt disallows', failed: false };
  if (r.status >= 400) return { ok: false, reason: `HTTP ${r.status}`, failed: true };
  let final: URL;
  try {
    final = new URL(r.url);
  } catch {
    return { ok: false, reason: 'bad final url', failed: true };
  }
  const foundHost = new URL(link.href).hostname.toLowerCase();
  const host = final.hostname.toLowerCase();
  if (final.protocol !== 'https:') return { ok: false, reason: 'not https', failed: false };
  // Allowed: an official / YouTube final host; the very host linked from the official page; or a
  // redirect the court's own gov.in / nic.in server sent (e.g. bombayhighcourt.gov.in → vconsol).
  const allowed =
    isOfficialHost(host) || YOUTUBE.has(host) || host === foundHost || isOfficialHost(foundHost);
  if (!allowed)
    return { ok: false, reason: `redirects off the official link (${host})`, failed: false };
  return {
    ok: true,
    final: r,
    link: {
      title: titleOf(link.text, 'Live stream'),
      href: link.href,
      url: final.toString().slice(0, 500),
      platform: YOUTUBE.has(host) ? 'youtube' : 'website',
      sourcePageUrl,
    },
  };
}

export async function discoverCourt(
  homepageUrl: string | null,
  s = new Session(),
): Promise<CourtResult> {
  const res: CourtResult = {
    status: 'not_found',
    links: [],
    failed: [],
    rejected: [],
    filtered: [],
    error: null,
  };
  if (!homepageUrl || !isOfficialHost(new URL(homepageUrl).hostname)) {
    return { ...res, status: 'skipped', error: 'No official *.gov.in / *.nic.in homepage.' };
  }
  let home: Fetched | null;
  try {
    home = await s.get(homepageUrl, true);
  } catch (err) {
    return { ...res, status: 'error', error: `Homepage unreachable (${(err as Error).name}).` };
  }
  if (!home) return { ...res, status: 'blocked', error: 'robots.txt disallows the homepage.' };
  if (home.status >= 400 || !home.text) {
    return { ...res, status: 'error', error: `Homepage answered HTTP ${home.status}.` };
  }
  const homeUrl = home.url || homepageUrl;
  if (!isOfficialHost(new URL(homeUrl).hostname)) {
    return { ...res, status: 'error', error: 'Homepage redirects off gov.in / nic.in.' };
  }
  const seen = new Set<string>();
  const candidates = pageLinks(home.text, homeUrl)
    .filter((l) => isLive(l) || (isYoutube(l.href) && LIVE_RE.test(l.text)))
    .filter((l) => (seen.has(l.href) ? false : (seen.add(l.href), true)))
    .filter((l) => {
      const why = noiseReason(l.text, l.href);
      if (why) res.filtered.push(l.href);
      return !why;
    })
    .slice(0, MAX_LINKS_PER_PAGE);

  const urls = new Set<string>();
  const add = (l: FoundLink) => {
    if (noiseReason(l.title, l.href, l.url)) {
      res.filtered.push(l.href);
      return;
    }
    if (!urls.has(l.url)) {
      urls.add(l.url);
      res.links.push(l);
    }
  };
  for (const c of candidates) {
    const r = await resolve(s, c, homeUrl);
    if (!r.ok) {
      (r.failed ? res.failed : res.rejected).push({ href: c.href, reason: r.reason });
      continue;
    }
    // One level deeper: an official page that lists several streams (bench-wise / court-wise).
    const finalHost = new URL(r.final.url).hostname;
    if (isOfficialHost(finalHost) && r.final.text) {
      const inner = pageLinks(r.final.text, r.final.url).filter(
        (l) => l.href !== r.final.url && (isLive(l) || isYoutube(l.href) || ROOM_RE.test(l.text)),
      );
      if (inner.length >= 2) {
        for (const l of inner.slice(0, MAX_LISTING_LINKS)) {
          const rr = await resolve(s, l, r.final.url);
          if (rr.ok) add(rr.link);
          else (rr.failed ? res.failed : res.rejected).push({ href: l.href, reason: rr.reason });
        }
        continue;
      }
    }
    add(r.link);
  }
  if (res.links.length) res.status = 'found';
  else if (res.failed.length) res.status = 'error';
  if (res.status === 'error' && !res.error)
    res.error = 'Live-stream links found but not reachable.';
  if (res.status === 'not_found')
    res.error = 'No live-stream link on the homepage (may need JavaScript): add it by hand.';
  return res;
}

// --- Courts + storage ----------------------------------------------------------------------------
async function courtFor(w: CourtWebsite) {
  const rows = await db
    .selectFrom('courts')
    .select(['id', 'name', 'state', 'website_url'])
    .where('kind', '=', w.kind)
    .where('is_active', '=', true)
    .orderBy('name')
    .execute();
  const hits = rows.filter((r) => w.match.test(r.name));
  return hits.find((r) => !/\bbench\b|\sat\s/i.test(r.name)) ?? hits[0] ?? null;
}
const homepageFor = (w: CourtWebsite, own: string | null) => {
  if (own) {
    try {
      const u = new URL(own);
      if (u.protocol === 'https:' && isOfficialHost(u.hostname)) return u.toString();
    } catch {
      /* not a URL: use the list */
    }
  }
  return w.homepageUrl;
};

async function save(courtId: string, homepageUrl: string, r: CourtResult) {
  const now = new Date();
  await db.transaction().execute(async (trx) => {
    for (const l of r.links) {
      const kind = isOfficialHost(new URL(l.url).hostname)
        ? new URL(l.url).hostname.endsWith('.nic.in')
          ? 'nic'
          : 'gov'
        : l.platform === 'youtube'
          ? 'youtube'
          : 'web';
      await trx
        .insertInto('court_live_streams')
        .values({
          court_id: courtId,
          title: l.title,
          url: l.url,
          kind,
          source: 'discovered',
          found_href: l.href,
          source_page_url: l.sourcePageUrl,
          found_at: now,
          last_checked_at: now,
          status: 'active',
          fail_count: 0,
        })
        .onConflict((oc) =>
          oc
            .columns(['court_id', 'found_href'])
            .where('source', '=', 'discovered')
            .where('deleted_at', 'is', null)
            .doUpdateSet({
              title: l.title,
              url: l.url,
              kind,
              source_page_url: l.sourcePageUrl,
              last_checked_at: now,
              status: 'active',
              fail_count: 0,
              updated_at: now,
            }),
        )
        .execute();
    }
    // Stored before but not a stream by today's rules (rules PDF, notice, one-off video) → removed.
    if (r.filtered.length) {
      await trx
        .updateTable('court_live_streams')
        .set({ deleted_at: now, updated_at: now })
        .where('court_id', '=', courtId)
        .where('source', '=', 'discovered')
        .where('found_href', 'in', r.filtered)
        .where('deleted_at', 'is', null)
        .execute();
    }
    // A known link that failed this check: two in a row → broken.
    for (const f of r.failed) {
      await trx
        .updateTable('court_live_streams')
        .set({
          fail_count: sql<number>`fail_count + 1`,
          status: sql<string>`case when fail_count + 1 >= ${BROKEN_AFTER} then 'broken' else status end`,
          last_checked_at: now,
        })
        .where('court_id', '=', courtId)
        .where('source', '=', 'discovered')
        .where('found_href', '=', f.href)
        .where('deleted_at', 'is', null)
        .execute();
    }
    await trx
      .insertInto('court_stream_discovery')
      .values({
        court_id: courtId,
        homepage_url: homepageUrl,
        status: r.status,
        links_found: r.links.length,
        error: r.error,
        last_run_at: now,
      })
      .onConflict((oc) =>
        oc.column('court_id').doUpdateSet({
          homepage_url: homepageUrl,
          status: r.status,
          links_found: r.links.length,
          error: r.error,
          last_run_at: now,
        }),
      )
      .execute();
  });
}

/** Known links no longer on the official page: re-check them (two failures → broken). */
async function recheckMissing(courtId: string, seenHrefs: Set<string>, s: Session) {
  const rows = await db
    .selectFrom('court_live_streams')
    .select(['id', 'found_href', 'url'])
    .where('court_id', '=', courtId)
    .where('source', '=', 'discovered')
    .where('deleted_at', 'is', null)
    .execute();
  for (const r of rows) {
    if (r.found_href && seenHrefs.has(r.found_href)) continue;
    let ok = false;
    try {
      const f = await s.get(r.url, false);
      ok = !f || f.status < 400; // robots says no → cannot check: keep as it is
    } catch {
      ok = false;
    }
    await db
      .updateTable('court_live_streams')
      .set(
        ok
          ? { fail_count: 0, status: 'active', last_checked_at: new Date() }
          : {
              fail_count: sql<number>`fail_count + 1`,
              status: sql<string>`case when fail_count + 1 >= ${BROKEN_AFTER} then 'broken' else status end`,
              last_checked_at: new Date(),
            },
      )
      .where('id', '=', r.id)
      .execute();
  }
}

/** Stored discovered links that today's rules reject → removed, even if the page no longer lists them. */
async function sweepStoredNoise(courtId: string) {
  const rows = await db
    .selectFrom('court_live_streams')
    .select(['id', 'title', 'found_href', 'url'])
    .where('court_id', '=', courtId)
    .where('source', '=', 'discovered')
    .where('deleted_at', 'is', null)
    .execute();
  const ids = rows
    .filter((r) => noiseReason(r.title ?? '', r.found_href ?? r.url, r.url))
    .map((r) => r.id);
  if (!ids.length) return;
  const now = new Date();
  await db
    .updateTable('court_live_streams')
    .set({ deleted_at: now, updated_at: now })
    .where('id', 'in', ids)
    .execute();
}

export async function runForCourt(w: CourtWebsite, s = new Session()) {
  const court = await courtFor(w);
  if (!court) return { key: w.key, courtId: null, status: 'missing_court' as const };
  await sweepStoredNoise(court.id);
  const homepage = homepageFor(w, court.website_url);
  const r = await discoverCourt(homepage, s);
  await save(court.id, homepage, r);
  if (r.status !== 'skipped' && r.status !== 'blocked') {
    await recheckMissing(
      court.id,
      new Set([...r.links.map((l) => l.href), ...r.failed.map((f) => f.href)]),
      s,
    );
  }
  return { key: w.key, courtId: court.id, status: r.status, links: r.links.length };
}

/** All 26 courts, several hosts at a time (each host still gets one request every 3 s). */
export async function runStreamDiscovery() {
  const s = new Session();
  const queue = [...COURT_WEBSITES];
  const results: Awaited<ReturnType<typeof runForCourt>>[] = [];
  await Promise.all(
    Array.from({ length: streamTiming.concurrency }, async () => {
      for (let w = queue.shift(); w; w = queue.shift()) {
        try {
          results.push(await runForCourt(w, s));
        } catch (err) {
          logger.warn({ err, court: w.key }, 'live-stream discovery failed for a court');
        }
      }
    }),
  );
  const count = (st: string) => results.filter((r) => r.status === st).length;
  return {
    courts: results.length,
    found: count('found'),
    notFound: count('not_found'),
    errors: count('error'),
    blocked: count('blocked'),
    skipped: count('skipped'),
    missingCourt: count('missing_court'),
    requests: s.requests,
  };
}

/** When the finding rules last changed: a deploy re-runs discovery once if no run is newer. */
export const DISCOVERY_RULES_AT = new Date('2026-12-29T12:00:00Z');
/** After a deploy: run now when never run, or when every run is older than the current rules. */
export async function runStreamDiscoveryIfNeverRun() {
  const last = await db
    .selectFrom('court_stream_discovery')
    .select((eb) => eb.fn.max('last_run_at').as('at'))
    .executeTakeFirst();
  if (last?.at && new Date(last.at) >= DISCOVERY_RULES_AT) return { ran: false as const };
  return { ran: true as const, ...(await runStreamDiscovery()) };
}

// --- Admin ---------------------------------------------------------------------------------------
const editors = [authenticateAdmin(), allowAdmin(['moderator', 'super'])];
export const discoveryCourtParams = z.object({ courtId: z.string().uuid() }).strict();

async function discoveryItems(courtId?: string) {
  const courts = [] as { w: CourtWebsite; id: string | null; name: string; state: string | null }[];
  for (const w of COURT_WEBSITES) {
    const c = await courtFor(w);
    courts.push({
      w,
      id: c?.id ?? null,
      name: c?.name ?? w.courtName,
      state: c?.state ?? w.courtState,
    });
  }
  const pick = courtId ? courts.filter((c) => c.id === courtId) : courts;
  const ids = pick.map((c) => c.id).filter((x): x is string => !!x);
  const runs = ids.length
    ? await db
        .selectFrom('court_stream_discovery')
        .selectAll()
        .where('court_id', 'in', ids)
        .execute()
    : [];
  const links = ids.length
    ? await db
        .selectFrom('court_live_streams')
        .select([
          'id',
          'court_id',
          'title',
          'url',
          'kind',
          'link_type',
          'source',
          'status',
          'is_active',
          'source_page_url',
          'found_at',
          'last_checked_at',
          'fail_count',
        ])
        .where('court_id', 'in', ids)
        .where('deleted_at', 'is', null)
        .orderBy('created_at')
        .execute()
    : [];
  const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
  return pick.map((c) => {
    const run = runs.find((r) => r.court_id === c.id);
    return {
      court: c.id ? { id: c.id, name: c.name, state: c.state } : null,
      courtName: c.w.courtName,
      homepageUrl: run?.homepage_url ?? c.w.homepageUrl,
      status: (c.id ? (run?.status ?? 'not_run') : 'missing_court') as string,
      error: run?.error ?? (c.id ? null : 'This court is not in our courts table.'),
      lastRunAt: iso(run?.last_run_at ?? null),
      links: links
        .filter((l) => l.court_id === c.id)
        .map((l) => ({
          id: l.id,
          title: l.title,
          url: l.url,
          platform: l.kind === 'youtube' ? ('youtube' as const) : ('website' as const),
          type: l.link_type as 'live_stream' | 'vc_link' | 'display_board',
          source: l.source as 'admin' | 'discovered',
          status: l.status as 'active' | 'broken',
          isActive: l.is_active,
          sourcePageUrl: l.source_page_url,
          foundAt: iso(l.found_at),
          lastCheckedAt: iso(l.last_checked_at),
          failCount: l.fail_count,
        })),
    };
  });
}

/** Mounted inside the admin router (/v1/admin). */
export const adminStreamDiscoveryRouter = Router();
adminStreamDiscoveryRouter.get(
  '/court-live-streams/discovery',
  ...editors,
  asyncHandler(async (_req: Request, res: Response) => {
    sendList(res, await discoveryItems(), null);
  }),
);
adminStreamDiscoveryRouter.post(
  '/court-live-streams/discovery/:courtId/run',
  ...editors,
  validate({ params: discoveryCourtParams }),
  asyncHandler(async (req: Request<{ courtId: string }>, res: Response) => {
    const admin = requireAdmin(req);
    const ws: CourtWebsite[] = [];
    for (const w of COURT_WEBSITES) {
      if ((await courtFor(w))?.id === req.params.courtId) ws.push(w);
    }
    const w = ws[0];
    if (!w) throw AppError.notFound('This court has no official website on the discovery list.');
    await runForCourt(w);
    await insertAudit(db, {
      actorType: 'admin',
      actorId: admin.adminId,
      action: 'court_live_streams.discovery_run',
      targetType: 'court',
      targetId: req.params.courtId,
      ip: req.ip ?? null,
      meta: {},
    });
    sendResource(res, (await discoveryItems(req.params.courtId))[0]);
  }),
);

const nul = z.string().nullable();
export const discoveryItem = z.object({
  court: z.object({ id: z.string().uuid(), name: z.string(), state: nul }).nullable(),
  courtName: z.string(),
  homepageUrl: nul,
  status: z
    .enum(['found', 'not_found', 'blocked', 'error', 'skipped', 'not_run', 'missing_court'])
    .describe(
      'not_found = nothing on the homepage (often a JavaScript-only site): add the link by hand; ' +
        'skipped = no gov.in / nic.in homepage; blocked = robots.txt',
    ),
  error: nul,
  lastRunAt: nul,
  links: z.array(
    z.object({
      id: z.string().uuid(),
      title: z.string(),
      url: z.string(),
      platform: z.enum(['website', 'youtube']),
      type: z.enum(['live_stream', 'vc_link', 'display_board']),
      source: z.enum(['admin', 'discovered']),
      status: z.enum(['active', 'broken']).describe('broken = failed 2 checks in a row'),
      isActive: z.boolean().describe('false = hidden by an admin (PATCH isActive=false)'),
      sourcePageUrl: nul.describe('The official court page the link was found on'),
      foundAt: nul,
      lastCheckedAt: nul,
      failCount: z.number(),
    }),
  ),
});
