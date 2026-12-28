import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import { db } from '../../db/kysely.js';
import type { Json } from '../../db/types.js';
import { decodeCursor, encodeCursor } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { redis } from '../../lib/redis.js';
import { CourtProviderError, courtProvider, providerFailed } from './provider/gate.js';
import { paths } from './provider/endpoints.js';
import { caseTitle, COURT_SOURCE_LABEL } from './snapshot.js';

/**
 * Module 17-5: "Find my cases" (GET /api/partner/v2/search, ₹0.60 PAYG a call). The app sends an
 * advocate / party name and optional exact filters (picked with the free filter search); the
 * normalised query + page is cached 24 h and shared, so the same search by anyone costs nothing
 * and is not counted. Only uncached searches count to courtCaseSearchesPerMonth. "Add" on a
 * result = POST /v1/court-cases/link (17-1).
 */
export const SEARCH_FRESH_HOURS = 24;
export const PAGE_SIZE = 20;
export const MAX_PAGE = 10;

const name = z
  .string()
  .trim()
  .min(2, 'Enter at least 2 letters.')
  .max(100)
  .regex(/^[\p{L}\p{N} .,'&()/-]+$/u, "Use letters, digits and . , ' & ( ) / - only.");
const code = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .regex(/^[A-Za-z0-9]+$/, 'Pick a value from the filter list.')
    .transform((v) => v.toUpperCase());

export const searchQuery = z
  .object({
    advocate: name.optional(),
    party: name.optional(),
    stateCode: code(10).optional(),
    districtCode: code(10).optional(),
    courtCode: code(20).optional(),
    filingYear: z.coerce.number().int().min(1947).max(2100).optional(),
    status: z.enum(['PENDING', 'DISPOSED']).optional(),
    cursor: z.string().max(200).optional(),
  })
  .strict()
  .superRefine((q, ctx) => {
    if (!q.advocate && !q.party) {
      ctx.addIssue({
        code: 'custom',
        path: ['advocate'],
        message: 'Enter an advocate or a party name.',
      });
    }
  });
export type SearchQuery = z.infer<typeof searchQuery>;

const fold = (v: string | undefined) => v?.toLowerCase().replace(/\s+/g, ' ').trim() || undefined;

/** The normalised query (case / spaces folded, keys sorted) that the cache is keyed on. */
export function normaliseQuery(q: SearchQuery, page: number) {
  const n = {
    advocate: fold(q.advocate),
    party: fold(q.party),
    stateCode: q.stateCode,
    districtCode: q.districtCode,
    courtCode: q.courtCode,
    filingYear: q.filingYear,
    status: q.status,
    page,
  };
  const clean = Object.fromEntries(
    Object.entries(n)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  return { query: clean, hash: createHash('sha256').update(JSON.stringify(clean)).digest('hex') };
}

/** Our query → the provider's v2 search parameters (one value per key). */
export function providerParams(n: Record<string, unknown>) {
  const year = n.filingYear as number | undefined;
  return {
    advocates: n.advocate as string | undefined,
    litigants: n.party as string | undefined,
    nameMatchMode: 'all',
    stateCodes: n.stateCode as string | undefined,
    districtCodes: n.districtCode as string | undefined,
    courtCodes: n.courtCode as string | undefined,
    caseStatuses: n.status as string | undefined,
    filingDateFrom: year ? `${year}-01-01` : undefined,
    filingDateTo: year ? `${year}-12-31` : undefined,
    page: n.page as number,
    pageSize: PAGE_SIZE,
    includeFacetCounts: false,
  };
}

const str = (v: unknown, max = 300): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};
const strings = (v: unknown, max = 10): string[] =>
  (Array.isArray(v) ? v : [])
    .map((x) => str(x))
    .filter((x): x is string => x !== null)
    .slice(0, max);
const date = (v: unknown) => {
  const s = typeof v === 'string' ? v.slice(0, 10) : null;
  return s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
};

export interface SearchHit {
  cnr: string;
  title: string;
  caseType: string | null;
  caseTypeLabel: string | null;
  caseStatus: string | null;
  registrationNumber: string | null;
  filingDate: string | null;
  nextHearingDate: string | null;
  decisionDate: string | null;
  courtCode: string | null;
  courtName: string | null;
  judges: string[];
  petitioners: string[];
  respondents: string[];
  petitionerAdvocates: string[];
  respondentAdvocates: string[];
}

/** v2 search data → our hits (results have no title: "Petitioner vs Respondent"). */
export function normaliseResults(data: unknown): {
  hits: SearchHit[];
  totalHits: number | null;
  hasNext: boolean;
} {
  const d = (data ?? {}) as Record<string, unknown>;
  const lookup = ((d.enumDescriptions as Record<string, unknown> | undefined)?.enumLookup ??
    {}) as Record<string, Record<string, string> | undefined>;
  const hits: SearchHit[] = [];
  for (const r of Array.isArray(d.results) ? d.results : []) {
    if (!r || typeof r !== 'object') continue;
    const x = r as Record<string, unknown>;
    const cnr = str(x.cnr, 16);
    if (!cnr || !/^[A-Z]{4}[0-9]{12}$/.test(cnr)) continue;
    const petitioners = strings(x.petitioners);
    const respondents = strings(x.respondents);
    const caseType = str(x.caseType, 40);
    const courtCode = str(x.courtCode, 20);
    hits.push({
      cnr,
      title: caseTitle(petitioners, respondents),
      caseType,
      caseTypeLabel: caseType ? str(lookup.caseType?.[caseType], 200) : null,
      caseStatus: str(x.caseStatus, 40),
      registrationNumber: str(x.registrationNumber, 60),
      filingDate: date(x.filingDate),
      nextHearingDate: date(x.nextHearingDate),
      decisionDate: date(x.decisionDate),
      courtCode,
      courtName: courtCode ? str(lookup.courtCode?.[courtCode], 300) : null,
      judges: strings(x.judges),
      petitioners,
      respondents,
      petitionerAdvocates: strings(x.petitionerAdvocates),
      respondentAdvocates: strings(x.respondentAdvocates),
    });
  }
  const total = typeof d.totalHits === 'number' ? d.totalHits : null;
  const page = typeof d.page === 'number' ? d.page : 1;
  const hasNext =
    typeof d.hasNextPage === 'boolean'
      ? d.hasNextPage
      : total !== null
        ? page * PAGE_SIZE < total
        : hits.length === PAGE_SIZE;
  return { hits, totalHits: total, hasNext };
}

interface Cached {
  hits: SearchHit[];
  totalHits: number | null;
  hasNext: boolean;
  fetchedAt: Date;
  fromCache: boolean;
}

async function fromCache(hash: string, since: Date): Promise<Cached | null> {
  const r = await db
    .selectFrom('court_search_cache')
    .selectAll()
    .where('query_hash', '=', hash)
    .executeTakeFirst();
  if (!r) return null;
  const at = new Date(r.fetched_at);
  if (at < since && Date.now() - at.getTime() >= SEARCH_FRESH_HOURS * 3_600_000) return null;
  return {
    hits: r.results as unknown as SearchHit[],
    totalHits: r.total_hits,
    hasNext: r.has_next,
    fetchedAt: at,
    fromCache: at < since,
  };
}

/** GET /v1/court-cases/search */
export async function searchCases(userId: string, q: SearchQuery) {
  let page = 1;
  if (q.cursor) {
    const [p] = decodeCursor(q.cursor, [(v) => typeof v === 'string' && /^([2-9]|10)$/.test(v)]);
    page = Number(p);
  }
  const n = normaliseQuery(q, page);
  const startedAt = new Date();
  let result: Cached;
  try {
    result = await courtProvider.call<Cached>({
      endpoint: 'search.v2',
      path: paths.searchV2(),
      query: providerParams(n.query),
      trigger: 'user',
      userId,
      ref: n.hash.slice(0, 16),
      dedupeKey: n.hash,
      cached: () => fromCache(n.hash, startedAt),
      entitlement: 'courtCaseSearchesPerMonth',
      store: async (r) => {
        const out = normaliseResults(r.data);
        const v = {
          query: JSON.stringify(n.query) as unknown as Json,
          results: JSON.stringify(out.hits) as unknown as Json,
          total_hits: out.totalHits,
          has_next: out.hasNext,
          fetched_at: new Date(),
        };
        await db
          .insertInto('court_search_cache')
          .values({ query_hash: n.hash, ...v })
          .onConflict((oc) => oc.column('query_hash').doUpdateSet(v))
          .execute();
        return { ...out, fetchedAt: v.fetched_at, fromCache: false };
      },
    });
  } catch (err) {
    if (err instanceof CourtProviderError && err.status === 400) {
      throw AppError.validation([
        {
          location: 'query',
          path: 'courtCode',
          message: 'One of the filters is not valid. Pick it again from the list.',
          code: 'custom',
        },
      ]);
    }
    if (err instanceof CourtProviderError) throw providerFailed();
    throw err;
  }
  // Which results this advocate already has as a case.
  const cnrs = result.hits.map((h) => h.cnr);
  const mine =
    cnrs.length === 0
      ? []
      : await db
          .selectFrom('cases')
          .select(['id', 'cnr'])
          .where('advocate_id', '=', userId)
          .where('deleted_at', 'is', null)
          .where('cnr', 'in', cnrs)
          .execute();
  const byCnr = new Map(mine.map((c) => [c.cnr, c.id]));
  return {
    items: result.hits.map((h) => ({ ...h, existingCaseId: byCnr.get(h.cnr) ?? null })),
    nextCursor: result.hasNext && page < MAX_PAGE ? encodeCursor([String(page + 1)]) : null,
    totalHits: result.totalHits,
    cached: result.fromCache,
    fetchedAt: result.fetchedAt.toISOString(),
    source: COURT_SOURCE_LABEL,
  };
}

// --- Free filter search (court / state / district → exact filter value) ------------------------
export const FILTER_FIELDS = ['courtCode', 'stateCode', 'districtCode'] as const;
export const filtersQuery = z
  .object({
    q: z.string().trim().min(2).max(100),
    field: z.enum(FILTER_FIELDS).optional(),
    stateCode: code(10).optional(),
  })
  .strict();
const FILTER_TTL_SEC = 3600;

export async function searchFilters(userId: string, q: z.infer<typeof filtersQuery>) {
  const key = `advo:court:facets:${createHash('sha256')
    .update(JSON.stringify([q.q.toLowerCase(), q.field ?? '', q.stateCode ?? '']))
    .digest('hex')}`;
  const hit = await redis.get(key).catch(() => null);
  if (hit) return JSON.parse(hit) as { items: unknown[] };
  let items: {
    field: string;
    value: string;
    label: string;
    key: string | null;
    stateCode: string | null;
  }[];
  try {
    items = await courtProvider.call({
      endpoint: 'facets.search',
      path: paths.facetsSearch(),
      query: { q: q.q, field: q.field, stateCode: q.stateCode, limit: 10 },
      trigger: 'user',
      userId,
      store: async (r) => {
        const groups = ((r.data ?? {}) as { groups?: unknown }).groups;
        const out: typeof items = [];
        for (const g of Array.isArray(groups) ? groups : []) {
          const field = str((g as Record<string, unknown>).field, 40);
          if (!field || !(FILTER_FIELDS as readonly string[]).includes(field)) continue;
          for (const o of (g as { options?: unknown[] }).options ?? []) {
            const x = (o ?? {}) as Record<string, unknown>;
            const value = str(x.value, 20);
            const label = str(x.label, 300);
            if (!value || !label || !/^[A-Za-z0-9]+$/.test(value)) continue;
            const parents = (x.parents ?? {}) as Record<string, unknown>;
            out.push({
              field,
              value,
              label,
              key: str(x.key, 40),
              stateCode: str(parents.stateCode, 10),
            });
          }
        }
        return out.slice(0, 30);
      },
    });
  } catch (err) {
    if (err instanceof CourtProviderError) throw providerFailed();
    throw err;
  }
  const body = { items };
  await redis.set(key, JSON.stringify(body), 'EX', FILTER_TTL_SEC).catch(() => undefined);
  return body;
}

// --- Cache purge ---------------------------------------------------------------------------------
const stale = () => sql<Date>`now() - interval '7 days'`;
export async function countSearchCacheToPurge() {
  const r = await db
    .selectFrom('court_search_cache')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('fetched_at', '<', stale())
    .executeTakeFirstOrThrow();
  return { wouldDelete: Number(r.n) };
}
export async function purgeSearchCache() {
  const r = await db
    .deleteFrom('court_search_cache')
    .where('fetched_at', '<', stale())
    .executeTakeFirst();
  return { deleted: Number(r.numDeletedRows) };
}
