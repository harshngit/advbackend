import { createHash } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { db } from '../../db/kysely.js';
import type { Json } from '../../db/types.js';
import { AppError } from '../../lib/errors.js';
import { asyncHandler, sendResource } from '../../lib/http.js';
import { rateLimit } from '../../lib/rateLimit.js';
import { redis } from '../../lib/redis.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { findOwnLiveCase } from '../cases/case-access.js';
import { caseNotFound } from '../cases/cases.errors.js';
import { CourtProviderError, courtProvider, providerFailed } from './provider/gate.js';
import { paths } from './provider/endpoints.js';
import { getSnapshot } from './snapshots.js';

/**
 * Module 17-7: sections in a case + bare acts (India Code via eCourtsIndia). All paid answers are
 * stored and shared: the case's provisions per CNR + its last court update; a section / name
 * resolve / search / equivalents per normalised query + corpus version (GET acts/status, free,
 * cached 1 h). Only calls that cost money count to actSectionLookupsPerMonth.
 *   GET /v1/cases/:id/court-provisions
 *   GET /v1/acts/resolve?name=  /v1/acts/search?q=  /v1/acts/section?key=&number=&unit=
 *   GET /v1/acts/section/equivalents?key=&number=&unit=
 */
export const ACTS_SOURCE_LABEL = 'India Code (via eCourtsIndia)';
const PROVISIONS_RESERVE = 20;
const SEARCH_FRESH_DAYS = 30;

const sectionNotFound = () => AppError.notFound('This section was not found in India Code.');

// --- Corpus version (free) ------------------------------------------------------------------------
const VERSION_KEY = 'advo:court:acts:version';
export async function corpusVersion(userId: string | null): Promise<string> {
  const hit = await redis.get(VERSION_KEY).catch(() => null);
  if (hit) return hit;
  try {
    const v = await courtProvider.call<string>({
      endpoint: 'acts.status',
      path: paths.actsStatus(),
      trigger: 'user',
      userId,
      store: async (r) => {
        const d = (r.data ?? {}) as { version?: unknown };
        return typeof d.version === 'number' || typeof d.version === 'string'
          ? String(d.version).slice(0, 40)
          : 'unknown';
      },
    });
    await redis.set(VERSION_KEY, v, 'EX', 3600).catch(() => undefined);
    return v;
  } catch (err) {
    if (err instanceof CourtProviderError) throw providerFailed();
    throw err;
  }
}

// --- Shapes ---------------------------------------------------------------------------------------
const str = (v: unknown, max = 300): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
};
const bool = (v: unknown) => (typeof v === 'boolean' ? v : null);
const objs = (v: unknown) =>
  Array.isArray(v)
    ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
    : [];

function equivalents(v: unknown) {
  return objs(v)
    .slice(0, 20)
    .map((e) => ({
      key: str(e.key, 40),
      title: str(e.title),
      unit: str(e.unit, 10),
      number: str(e.number, 40),
      relation: str(e.relation, 40),
      direction: str(e.direction, 20) as 'successor' | 'predecessor' | null,
    }));
}
function offence(v: unknown) {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  return {
    cognizable: bool(o.cognizable),
    bailable: bool(o.bailable),
    punishment: str(o.punishment, 1000),
    triableBy: str(o.triable_by, 300),
    offences: objs(o.offences)
      .slice(0, 20)
      .map((x) => ({
        offence: str(x.offence, 500),
        cognizable: bool(x.cognizable),
        bailable: bool(x.bailable),
        punishment: str(x.punishment, 1000),
        triableBy: str(x.triable_by, 300),
      })),
  };
}
/** { act, section } of the provider → ours (null when the corpus has no such section). */
export function sectionView(v: unknown) {
  if (!v || typeof v !== 'object') return null;
  const w = v as Record<string, unknown>;
  const act = (w.act ?? {}) as Record<string, unknown>;
  const s = w.section as Record<string, unknown> | null | undefined;
  if (!s || typeof s !== 'object') return null;
  return {
    act: {
      key: str(act.key, 40),
      title: str(act.title),
      state: str(act.state, 10),
      year: typeof act.year === 'number' ? act.year : null,
      inForce: bool(act.in_force),
      url: str(act.url, 500),
    },
    unit: str(s.unit, 10),
    number: str(s.number, 40),
    heading: str(s.heading, 500),
    text: str(s.text, 200_000),
    offence: offence(s.offence),
    offenceSource: str(s.offence_source, 80),
    equivalents: equivalents(s.equivalents),
    url: str(s.url, 500),
  };
}

const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fold = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

function mapErr(err: unknown): never {
  if (err instanceof CourtProviderError) {
    if (err.status === 404) throw sectionNotFound();
    if (err.status === 400) {
      throw AppError.validation([
        { location: 'query', path: 'key', message: 'Check the act and section.', code: 'custom' },
      ]);
    }
    throw providerFailed();
  }
  throw err;
}

// --- Sections in a case ---------------------------------------------------------------------------
export async function caseProvisions(userId: string, caseId: string) {
  if (!(await findOwnLiveCase(db, userId, caseId))) throw caseNotFound();
  const w = await db
    .selectFrom('cnr_watches')
    .select('cnr')
    .where('case_id', '=', caseId)
    .where('advocate_id', '=', userId)
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (!w) throw AppError.notFound('This case is not linked to court data.');
  const cnr = w.cnr.trim();
  const snap = await getSnapshot(db, cnr);
  const version = snap?.data.providerUpdatedAt ?? snap?.fetchedAt.toISOString() ?? '';
  const base = {
    cnr,
    source: ACTS_SOURCE_LABEL,
    // The citations themselves are free (Case Detail): shown even before the texts are fetched.
    citations: snap?.data.provisions ?? [],
  };
  if ((snap?.data.provisions.length ?? 0) === 0) {
    return { ...base, provisions: [], fetchedAt: null };
  }
  const cached = async () => {
    const r = await db
      .selectFrom('court_case_provisions')
      .selectAll()
      .where('cnr', '=', cnr)
      .executeTakeFirst();
    return r && r.provider_updated_at === version ? r : null;
  };
  let row: Awaited<ReturnType<typeof cached>>;
  try {
    row = await courtProvider.call({
      endpoint: 'case.provisions',
      path: paths.provisions(cnr),
      trigger: 'user',
      userId,
      ref: cnr,
      dedupeKey: cnr,
      reserveUnits: PROVISIONS_RESERVE,
      cached,
      entitlement: 'actSectionLookupsPerMonth',
      charge: (r) => {
        const list = objs((r.data as { provisions?: unknown } | null)?.provisions);
        const distinct = new Set(
          list
            .map((p) => sectionView(p.section))
            .filter((s) => s !== null)
            .map((s) => `${s!.act.key}|${s!.unit}|${s!.number}`),
        );
        return { charged: distinct.size > 0, units: distinct.size };
      },
      store: async (r) => {
        const list = objs((r.data as { provisions?: unknown } | null)?.provisions);
        const provisions = list.slice(0, 200).map((p) => ({
          actAsWritten: str(p.act_as_written),
          actKey: str(p.act_key, 40),
          unit: str(p.unit, 10),
          number: str(p.number, 40),
          section: sectionView(p.section),
        }));
        const distinct = new Set(
          provisions
            .filter((p) => p.section)
            .map((p) => `${p.section!.act.key}|${p.section!.unit}|${p.section!.number}`),
        );
        const v = {
          provider_updated_at: version,
          data: JSON.stringify(provisions) as unknown as Json,
          sections_charged: distinct.size,
          fetched_at: new Date(),
        };
        return db
          .insertInto('court_case_provisions')
          .values({ cnr, ...v })
          .onConflict((oc) => oc.column('cnr').doUpdateSet(v))
          .returningAll()
          .executeTakeFirstOrThrow();
      },
    });
  } catch (err) {
    if (err instanceof CourtProviderError && err.status === 404) {
      return { ...base, provisions: [], fetchedAt: null };
    }
    mapErr(err);
  }
  return {
    ...base,
    provisions: row!.data as unknown[],
    fetchedAt: new Date(row!.fetched_at).toISOString(),
  };
}

// --- Bare acts --------------------------------------------------------------------------------------
const actKey = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9]{1,10}(?:\/[a-z0-9]{1,10}){1,3}$/, 'An act key looks like 1860/45 (IPC).');
const number = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9._-]{1,40}$/, 'A section number looks like 420 or 498A.');
const UNITS = ['s', 'a', 'r', 'o', 'sch', 'para'] as const;
export const sectionQuery = z
  .object({ key: actKey, number, unit: z.enum(UNITS).default('s') })
  .strict();
export const resolveQuery = z
  .object({
    name: z.string().trim().min(2).max(200),
    state: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{2}$/)
      .transform((v) => v.toUpperCase())
      .optional(),
    year: z.coerce.number().int().min(1800).max(2100).optional(),
  })
  .strict();
export const actSearchQuery = z
  .object({
    q: z.string().trim().min(2).max(200),
    state: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{2}$/)
      .transform((v) => v.toUpperCase())
      .optional(),
  })
  .strict();

export async function getSection(userId: string, q: z.infer<typeof sectionQuery>) {
  const version = await corpusVersion(userId);
  const cached = async () => {
    const r = await db
      .selectFrom('act_sections')
      .select('data')
      .where('act_key', '=', q.key)
      .where('unit', '=', q.unit)
      .where('number', '=', q.number)
      .where('corpus_version', '=', version)
      .executeTakeFirst();
    return r ? (r.data as unknown as NonNullable<ReturnType<typeof sectionView>>) : null;
  };
  try {
    const section = await courtProvider.call({
      endpoint: 'acts.section',
      path: paths.actSection(q.key, q.number),
      query: { unit: q.unit },
      trigger: 'user',
      userId,
      ref: `${q.key}/${q.unit}/${q.number}`,
      dedupeKey: `${q.key}|${q.unit}|${q.number}|${version}`,
      cached,
      entitlement: 'actSectionLookupsPerMonth',
      store: async (r) => {
        const s = sectionView(r.data);
        if (!s) throw sectionNotFound();
        await db
          .insertInto('act_sections')
          .values({
            act_key: q.key,
            unit: q.unit,
            number: q.number,
            corpus_version: version,
            data: JSON.stringify(s) as unknown as Json,
          })
          .onConflict((oc) => oc.doNothing())
          .execute();
        return s;
      },
    });
    return { ...section, corpusVersion: version, source: ACTS_SOURCE_LABEL };
  } catch (err) {
    mapErr(err);
  }
}

/** resolve / search / equivalents: one shared row per normalised query + corpus version. */
async function lookup<T>(
  userId: string,
  kind: 'resolve' | 'search' | 'equivalents',
  query: Record<string, unknown>,
  call: (cached: () => Promise<T | null>, save: (data: T) => Promise<T>, key: string) => Promise<T>,
): Promise<T> {
  const version = await corpusVersion(userId);
  const key = hash(query);
  const cached = async () => {
    const r = await db
      .selectFrom('act_lookups')
      .select(['data', 'fetched_at'])
      .where('kind', '=', kind)
      .where('query_hash', '=', key)
      .where('corpus_version', '=', version)
      .executeTakeFirst();
    if (!r) return null;
    if (
      kind === 'search' &&
      Date.now() - new Date(r.fetched_at).getTime() > SEARCH_FRESH_DAYS * 86_400_000
    ) {
      return null;
    }
    return r.data as T;
  };
  const save = async (data: T) => {
    const v = {
      query: JSON.stringify(query) as unknown as Json,
      data: JSON.stringify(data) as unknown as Json,
      fetched_at: new Date(),
    };
    await db
      .insertInto('act_lookups')
      .values({ kind, query_hash: key, corpus_version: version, ...v })
      .onConflict((oc) => oc.columns(['kind', 'query_hash', 'corpus_version']).doUpdateSet(v))
      .execute();
    return data;
  };
  try {
    return await call(cached, save, `${kind}|${key}|${version}`);
  } catch (err) {
    mapErr(err);
  }
}

const actRef = (a: Record<string, unknown>) => ({
  key: str(a.key, 40),
  title: str(a.title),
  state: str(a.state, 10),
  year: typeof a.year === 'number' ? a.year : null,
  url: str(a.url, 500),
});

export async function resolveAct(userId: string, q: z.infer<typeof resolveQuery>) {
  const query = { name: fold(q.name), state: q.state ?? null, year: q.year ?? null };
  type Resolved = {
    match: ReturnType<typeof actRef> | null;
    candidates: ReturnType<typeof actRef>[];
  };
  const data = await lookup<Resolved>(userId, 'resolve', query, (cached, save, dedupeKey) =>
    courtProvider.call({
      endpoint: 'acts.resolve',
      path: paths.actsResolve(),
      query: { name: q.name, state: q.state, year: q.year },
      trigger: 'user',
      userId,
      dedupeKey,
      cached,
      entitlement: 'actSectionLookupsPerMonth',
      // Charged only when an act matched (Part B).
      charge: (r) => ({ charged: !!(r.data as { match?: unknown } | null)?.match }),
      store: (r) => {
        const d = (r.data ?? {}) as Record<string, unknown>;
        return save({
          match:
            d.match && typeof d.match === 'object'
              ? actRef(d.match as Record<string, unknown>)
              : null,
          candidates: objs(d.candidates).slice(0, 20).map(actRef),
        });
      },
    }),
  );
  return { ...data, source: ACTS_SOURCE_LABEL };
}

export async function searchActs(userId: string, q: z.infer<typeof actSearchQuery>) {
  const query = { q: fold(q.q), state: q.state ?? null };
  type Hits = { total: number | null; hits: Record<string, string | null>[] };
  const data = await lookup<Hits>(userId, 'search', query, (cached, save, dedupeKey) =>
    courtProvider.call({
      endpoint: 'acts.search',
      path: paths.actsSearch(),
      query: { q: q.q, state: q.state, limit: 20 },
      trigger: 'user',
      userId,
      dedupeKey,
      cached,
      entitlement: 'actSectionLookupsPerMonth',
      store: (r) => {
        const d = (r.data ?? {}) as Record<string, unknown>;
        return save({
          total: typeof d.total === 'number' ? d.total : null,
          hits: objs(d.hits)
            .slice(0, 50)
            .map((h) => ({
              key: str(h.key, 40),
              title: str(h.title),
              unit: str(h.unit, 10),
              number: str(h.number, 40),
              heading: str(h.heading, 500),
              url: str(h.url, 500),
            })),
        });
      },
    }),
  );
  return { ...data, source: ACTS_SOURCE_LABEL };
}

export async function sectionEquivalents(userId: string, q: z.infer<typeof sectionQuery>) {
  const query = { key: q.key, unit: q.unit, number: q.number };
  try {
    const data = await lookup<{ equivalents: ReturnType<typeof equivalents> }>(
      userId,
      'equivalents',
      query,
      (cached, save, dedupeKey) =>
        courtProvider
          .call({
            endpoint: 'acts.equivalents',
            path: paths.actEquivalents(q.key, q.number),
            query: { unit: q.unit },
            trigger: 'user',
            userId,
            dedupeKey,
            cached,
            entitlement: 'actSectionLookupsPerMonth',
            store: (r) =>
              save({
                equivalents: equivalents((r.data as { equivalents?: unknown } | null)?.equivalents),
              }),
          })
          .catch(async (err) => {
            // 404 EQUIVALENTS_NOT_FOUND: no old ↔ new mapping (free); remembered too.
            if (err instanceof CourtProviderError && err.status === 404)
              return save({ equivalents: [] });
            throw err;
          }),
    );
    return { ...query, ...data, source: ACTS_SOURCE_LABEL };
  } catch (err) {
    mapErr(err);
  }
}

// --- Routes ---------------------------------------------------------------------------------------
const guard = [authenticate(), allow(['advocate'], { verified: true })];
const actsLimit = rateLimit({
  name: 'court-acts',
  limit: 120,
  windowSec: 3600,
  key: (req) => req.auth?.userId,
});
export const caseIdParams = z.object({ id: z.string().uuid() }).strict();

/** Mounted at /v1/acts. */
export const actsRouter = Router();
actsRouter.get(
  '/resolve',
  ...guard,
  actsLimit,
  validate({ query: resolveQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    sendResource(res, await resolveAct(requireAuth(req).userId, req.query as never));
  }),
);
actsRouter.get(
  '/search',
  ...guard,
  actsLimit,
  validate({ query: actSearchQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    sendResource(res, await searchActs(requireAuth(req).userId, req.query as never));
  }),
);
actsRouter.get(
  '/section',
  ...guard,
  actsLimit,
  validate({ query: sectionQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    sendResource(res, await getSection(requireAuth(req).userId, req.query as never));
  }),
);
actsRouter.get(
  '/section/equivalents',
  ...guard,
  actsLimit,
  validate({ query: sectionQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    sendResource(res, await sectionEquivalents(requireAuth(req).userId, req.query as never));
  }),
);
/** Mounted at /v1/cases. */
export const caseProvisionsRouter = Router();
caseProvisionsRouter.get(
  '/:id/court-provisions',
  ...guard,
  actsLimit,
  validate({ params: caseIdParams }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    sendResource(res, await caseProvisions(requireAuth(req).userId, req.params.id));
  }),
);

// --- Response schemas (OpenAPI) -------------------------------------------------------------------
const nul = z.string().nullable();
const nb = z.boolean().nullable();
const equivalent = z.object({
  key: nul,
  title: nul,
  unit: nul,
  number: nul,
  relation: nul,
  direction: z.enum(['successor', 'predecessor']).nullable().describe('successor = the newer law'),
});
const offenceItem = z.object({
  cognizable: nb,
  bailable: nb,
  punishment: nul,
  triableBy: nul,
});
export const sectionSchema = z.object({
  act: z.object({
    key: nul,
    title: nul,
    state: nul,
    year: z.number().nullable(),
    inForce: nb,
    url: nul,
  }),
  unit: nul,
  number: nul,
  heading: nul,
  text: nul,
  offence: offenceItem
    .extend({ offences: z.array(offenceItem.extend({ offence: nul })) })
    .nullable(),
  offenceSource: nul,
  equivalents: z.array(equivalent),
  url: nul,
});
export const sectionResponse = sectionSchema.extend({
  corpusVersion: z.string(),
  source: z.literal(ACTS_SOURCE_LABEL),
});
const actRefSchema = z.object({
  key: nul,
  title: nul,
  state: nul,
  year: z.number().nullable(),
  url: nul,
});
export const resolveResponse = z.object({
  match: actRefSchema.nullable().describe('null = not sure: show candidates'),
  candidates: z.array(actRefSchema),
  source: z.literal(ACTS_SOURCE_LABEL),
});
export const actSearchResponse = z.object({
  total: z.number().nullable(),
  hits: z.array(z.object({ key: nul, title: nul, unit: nul, number: nul, heading: nul, url: nul })),
  source: z.literal(ACTS_SOURCE_LABEL),
});
export const equivalentsResponse = z.object({
  key: z.string(),
  unit: z.string(),
  number: z.string(),
  equivalents: z.array(equivalent),
  source: z.literal(ACTS_SOURCE_LABEL),
});
export const caseProvisionsResponse = z.object({
  cnr: z.string(),
  source: z.literal(ACTS_SOURCE_LABEL),
  citations: z.array(z.object({ act: nul, actKey: nul, unit: nul, number: nul })),
  provisions: z.array(
    z.object({
      actAsWritten: nul,
      actKey: nul,
      unit: nul,
      number: nul,
      section: sectionSchema.nullable().describe('null = not in India Code (free)'),
    }),
  ),
  fetchedAt: nul,
});
