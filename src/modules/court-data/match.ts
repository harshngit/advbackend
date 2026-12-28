import { sql } from 'kysely';
import type { Executor } from '../auth/auth.repo.js';
import type { CourtData } from './snapshot.js';

/**
 * Court data → one of our courts (plans/17-court-data.md §4, 17-1).
 *  1. the CNR establishment code (first 6 chars) is already mapped → that court;
 *  2. else name similarity (pg_trgm) among courts of the same state (provider `state` letters =
 *     courts.external_state_code), + a bonus when the district matches: top ≥ 0.55 and 0.15
 *     ahead of the next → mapped automatically (source 'auto');
 *  3. else "unsure" → the app shows up to 5 candidates (409 COURT_MATCH_NEEDED).
 * Admin mappings are never overwritten; an advocate's pick is saved as 'advocate'.
 */
export interface CourtCandidate {
  id: string;
  name: string;
  district: string | null;
  state: string;
  score: number;
}

export type MatchResult =
  | { status: 'matched'; courtId: string; source: 'auto' | 'advocate' | 'admin' }
  | { status: 'needed'; candidates: CourtCandidate[] };

export const AUTO_MIN_SCORE = 0.55;
export const AUTO_MIN_LEAD = 0.15;

export async function candidatesFor(
  ex: Executor,
  d: CourtData,
  limit = 5,
): Promise<CourtCandidate[]> {
  const name = d.courtName ?? '';
  if (name === '') return [];
  const district = (d.district ?? '').toLowerCase();
  const state = d.state ?? '';
  const { rows } = await sql<CourtCandidate>`
    select c.id, c.name, c.district, c.state,
           (greatest(similarity(c.name, ${name}), similarity(coalesce(c.complex_name, ''), ${name}))
            + case when ${district} <> '' and lower(coalesce(c.district, '')) = ${district}
                   then 0.1 else 0 end)::float8 as score
      from courts c
     where c.is_active
       and (${state} = '' or c.external_state_code = ${state} or c.external_state_code is null)
     order by score desc, c.name
     limit ${limit}`.execute(ex);
  return rows.map((r) => ({ ...r, score: Math.round(Number(r.score) * 100) / 100 }));
}

export async function matchCourt(ex: Executor, d: CourtData): Promise<MatchResult> {
  const known = await ex
    .selectFrom('court_establishments as e')
    .innerJoin('courts as c', 'c.id', 'e.court_id')
    .select(['e.court_id', 'e.source'])
    .where('e.code', '=', d.establishmentCode)
    .where('c.is_active', '=', true)
    .executeTakeFirst();
  if (known) {
    return {
      status: 'matched',
      courtId: known.court_id,
      source: known.source as 'auto' | 'advocate' | 'admin',
    };
  }
  const candidates = await candidatesFor(ex, d);
  const [top, second] = candidates;
  if (
    top &&
    top.score >= AUTO_MIN_SCORE &&
    (!second || top.score - second.score >= AUTO_MIN_LEAD)
  ) {
    await saveEstablishment(ex, d, top.id, 'auto');
    return { status: 'matched', courtId: top.id, source: 'auto' };
  }
  return { status: 'needed', candidates };
}

/** Remembers code → court. Never replaces an admin mapping; an advocate pick replaces 'auto'. */
export async function saveEstablishment(
  ex: Executor,
  d: CourtData,
  courtId: string,
  source: 'auto' | 'advocate' | 'admin',
  adminId: string | null = null,
): Promise<void> {
  const values = {
    court_id: courtId,
    source,
    court_name: d.courtName,
    state: d.state,
    district: d.district,
    admin_id: adminId,
    updated_at: new Date(),
  };
  await ex
    .insertInto('court_establishments')
    .values({ code: d.establishmentCode, ...values })
    .onConflict((oc) => {
      if (source === 'auto') return oc.column('code').doNothing();
      const up = oc.column('code').doUpdateSet(values);
      // An advocate's pick replaces only an automatic match, never an admin mapping.
      return source === 'admin' ? up : up.where('court_establishments.source', '=', 'auto');
    })
    .execute();
}
