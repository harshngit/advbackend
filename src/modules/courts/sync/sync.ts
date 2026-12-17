import { sql } from 'kysely';
import { db as defaultDb } from '../../../db/kysely.js';
import type { Executor } from '../../auth/auth.repo.js';
import { insertAudit } from '../../audit/audit.repo.js';
import {
  HIGH_COURT_NAMES,
  highCourtKey,
  KNOWN_COURTS,
  mapUnit,
  nameKey,
  syncUnits,
  type CourtDraft,
  type Oddity,
} from './mapping.js';
import type { CourtStructureProvider } from './provider.js';

/**
 * Court-structure sync: source → courts. Never deletes; a synced court the source stops listing is
 * switched off after 2 runs in a row. Courts we already had (source manual: seed, admin, CSV) are
 * matched by name inside their state, get the source's codes and keep everything else; a field an
 * admin locked is never written. One transaction per state. Dry run (the default) writes nothing.
 */
export const MISSES_BEFORE_DEACTIVATION = 2;
/** A state that suddenly lost this many courts is a broken answer, not news: nothing is written. */
const MAX_MISSING_SHARE = 0.2;
const MAX_MISSING_MIN = 10;

/** Our existing names that the source writes differently (same court). */
const NAME_ALIASES: Record<string, string> = {
  'City Civil and Sessions Court, Mumbai': 'City Civil Court, Mumbai',
};

export interface StateReport {
  state: string;
  codes: string[];
  sourceComplexes: number;
  courts: number;
  new: number;
  updated: number;
  unchanged: number;
  matched: number;
  skipped: number;
  deactivationCandidates: string[];
  deactivated: string[];
  reactivated: number;
  error?: string;
}
export interface MatchReport {
  matched: { id: string; name: string; state: string; source: string; complexName: string }[];
  /** Courts we had (seed / admin) that the source does not have under a name we recognise. */
  unmatched: { id: string; name: string; state: string; district: string | null }[];
  usedByUsers: { id: string; name: string; profiles: number; cases: number }[];
}
export interface SyncReport {
  mode: 'dry-run' | 'apply';
  provider: string;
  startedAt: string;
  finishedAt: string;
  totals: Omit<StateReport, 'state' | 'codes' | 'deactivationCandidates' | 'deactivated'> & {
    deactivationCandidates: number;
    deactivated: number;
    failedStates: number;
  };
  states: StateReport[];
  matching: MatchReport;
  /** High Courts / benches the subordinate courts of a state could not be linked to. */
  missingParents: string[];
  oddities: Oddity[];
}

interface Row {
  id: string;
  name: string;
  kind: string;
  state: string;
  district: string | null;
  city: string | null;
  taluka: string | null;
  complex_name: string | null;
  parent_court_id: string | null;
  is_active: boolean;
  source: string;
  external_state_code: string | null;
  external_district_code: string | null;
  external_complex_code: string | null;
  sync_misses: number;
  deactivated_by_sync: boolean;
  admin_locked_fields: string[];
}

const extKey = (s: string | null, d: string | null, c: string | null) => `${s}|${d}|${c ?? ''}`;
const stateName = (s: string) => s.trim().toLowerCase();

async function loadCourts(executor: Executor): Promise<Row[]> {
  return executor
    .selectFrom('courts')
    .select([
      'id',
      'name',
      'kind',
      'state',
      'district',
      'city',
      'taluka',
      'complex_name',
      'parent_court_id',
      'is_active',
      'source',
      'external_state_code',
      'external_district_code',
      'external_complex_code',
      'sync_misses',
      'deactivated_by_sync',
      'admin_locked_fields',
    ])
    .execute();
}

/** The directory in memory: lookups by external code, by name in a state, by id. */
class Directory {
  byExt = new Map<string, Row>();
  byName = new Map<string, Row>();
  byId = new Map<string, Row>();
  /** state code | complex code: a complex that moved to another district keeps its row. */
  byComplex = new Map<string, Row>();
  constructor(rows: Row[]) {
    for (const r of rows) this.put(r);
  }
  put(r: Row) {
    this.byId.set(r.id, r);
    this.byName.set(`${stateName(r.state)}|${r.name.toLowerCase()}`, r);
    if (r.external_state_code && r.external_complex_code && r.external_district_code !== 'HC') {
      this.byComplex.set(`${r.external_state_code}|${r.external_complex_code}`, r);
    }
    if (r.external_state_code) {
      this.byExt.set(
        extKey(r.external_state_code, r.external_district_code, r.external_complex_code),
        r,
      );
    }
  }
  find(ext: CourtDraft['external']): Row | undefined {
    return (
      this.byExt.get(extKey(ext.stateCode, ext.districtCode, ext.complexCode)) ??
      (ext.districtCode !== 'HC' && ext.complexCode
        ? this.byComplex.get(`${ext.stateCode}|${ext.complexCode}`)
        : undefined)
    );
  }
  forget(r: Row) {
    this.byName.delete(`${stateName(r.state)}|${r.name.toLowerCase()}`);
  }
  nameTaken(state: string, name: string, self?: string) {
    const r = this.byName.get(`${stateName(state)}|${name.toLowerCase()}`);
    return Boolean(r && r.id !== self);
  }
  /** One of our own (not yet synced) courts with this name in this state, if exactly one. */
  manualMatch(d: CourtDraft): Row | undefined {
    const known = KNOWN_COURTS[d.key];
    const row = known && this.byName.get(`${stateName(known.state)}|${known.name.toLowerCase()}`);
    if (row && row.source === 'manual' && !row.external_state_code) return row;
    const want = nameKey(d.name);
    const found = [...this.byId.values()].filter(
      (r) =>
        r.source === 'manual' &&
        !r.external_state_code &&
        (d.kind === 'high_court' || d.kind === 'supreme_court'
          ? r.kind === d.kind
          : r.kind !== 'high_court' && r.kind !== 'supreme_court') &&
        stateName(r.state) === stateName(d.state) &&
        nameKey(NAME_ALIASES[r.name] ?? r.name) === want,
    );
    return found.length === 1 ? found[0] : undefined;
  }
}

export interface SyncOptions {
  provider: CourtStructureProvider;
  apply: boolean;
  /** Only these source state codes (e.g. MH). Default: every state. */
  states?: string[];
  db?: typeof defaultDb;
  log?: (line: string) => void;
  /** Called after each state (for progress output). */
  onState?: (report: StateReport) => void;
  /** false for cached data: the same old answer twice is not two misses. Default true. */
  countMisses?: boolean;
}

const PENDING = 'new';

export async function runCourtSync(options: SyncOptions): Promise<SyncReport> {
  const database = options.db ?? defaultDb;
  const log = options.log ?? (() => undefined);
  const startedAt = new Date();
  let dir = new Directory(await loadCourts(database));
  const sourceStates = await options.provider.states();
  const only = options.states?.map((s) => s.toUpperCase());
  const units = syncUnits(sourceStates).filter(
    (u) => !only || u.codes.some((c) => only.includes(c)),
  );
  // Every High Court / bench key → its court id (PENDING in a dry run before it exists).
  const keyIds = new Map<string, string>();
  for (const r of dir.byId.values()) {
    if (r.external_state_code && r.external_district_code === 'HC') {
      const unit = r.external_state_code === 'MG' ? 'ML' : r.external_state_code;
      keyIds.set(
        r.external_complex_code
          ? `${highCourtKey(unit)}:${r.external_complex_code}`
          : highCourtKey(unit),
        r.id,
      );
    }
  }
  const states: StateReport[] = [];
  const oddities: Oddity[] = [];
  const missingParents = new Set<string>();
  const matched: MatchReport['matched'] = [];

  for (const unit of units) {
    const report: StateReport = {
      state: unit.name,
      codes: unit.codes,
      sourceComplexes: 0,
      courts: 0,
      new: 0,
      updated: 0,
      unchanged: 0,
      matched: 0,
      skipped: 0,
      deactivationCandidates: [],
      deactivated: [],
      reactivated: 0,
    };
    states.push(report);
    try {
      const complexes = (
        await Promise.all(unit.codes.map((c) => options.provider.complexes(c)))
      ).flat();
      const mapped = mapUnit(unit, complexes);
      report.sourceComplexes = complexes.length;
      report.courts = mapped.drafts.length;
      report.skipped = mapped.skipped;
      oddities.push(...mapped.oddities);

      const parentId = (d: CourtDraft): string | null => {
        if (!d.parent) return null;
        if ('key' in d.parent) {
          const id = keyIds.get(d.parent.key);
          if (!id) missingParents.add(`${d.state}: ${d.parent.key}`);
          return id ?? null;
        }
        const hc = d.parent.highCourtOf;
        const id = keyIds.get(highCourtKey(hc));
        if (id) return id;
        const named = HIGH_COURT_NAMES[hc];
        const row = named
          ? [...dir.byId.values()].find(
              (r) => r.kind === 'high_court' && nameKey(r.name) === nameKey(named),
            )
          : undefined;
        if (row) {
          keyIds.set(highCourtKey(hc), row.id);
          return row.id;
        }
        missingParents.add(
          `${unit.name}: ${named ?? `High Court (${hc})`} is not in the source or our list`,
        );
        return null;
      };

      const work = async (trx: Executor | null) => {
        if (trx) {
          // Fetching took a while: start from what the directory holds NOW, and keep admin edits
          // out until this state is written.
          await sql`lock table courts in share row exclusive mode`.execute(trx);
          dir = new Directory(await loadCourts(trx));
        }
        const now = new Date();
        const seen = new Set<string>();
        for (const d of mapped.drafts) {
          const ext = d.external;
          let row = dir.find(ext);
          let isMatch = false;
          if (!row) {
            row = dir.manualMatch(d);
            isMatch = Boolean(row);
          }
          const parent = parentId(d);
          const parentValue = parent === PENDING ? null : parent;
          const locked = new Set(row?.admin_locked_fields ?? []);

          if (!row) {
            let name = d.name;
            if (dir.nameTaken(d.state, name))
              name = `${name} (${ext.complexCode ?? ext.districtCode})`;
            report.new += 1;
            const values = {
              name,
              kind: d.kind,
              state: d.state,
              district: d.district,
              city: d.city,
              taluka: d.taluka,
              complex_name: d.complexName,
              parent_court_id: parentValue,
              source: options.provider.name,
              external_state_code: ext.stateCode,
              external_district_code: ext.districtCode,
              external_complex_code: ext.complexCode,
              last_synced_at: now,
            };
            const id = trx
              ? (
                  await trx
                    .insertInto('courts')
                    .values(values)
                    .returning('id')
                    .executeTakeFirstOrThrow()
                ).id
              : `${PENDING}:${d.key}`;
            const created: Row = {
              id,
              ...values,
              is_active: true,
              sync_misses: 0,
              deactivated_by_sync: false,
              admin_locked_fields: [],
            };
            dir.put(created);
            seen.add(id);
            if (d.kind === 'high_court' || d.kind === 'supreme_court')
              keyIds.set(d.key, trx ? id : PENDING);
            continue;
          }

          seen.add(row.id);
          if (d.kind === 'high_court' || d.kind === 'supreme_court') keyIds.set(d.key, row.id);
          const set: Record<string, unknown> = {};
          const change = (column: keyof Row, value: unknown, onlyIfBlank: boolean) => {
            if (locked.has(column) || value === undefined) return;
            if (onlyIfBlank && row[column] !== null) return;
            if (row[column] !== value) set[column] = value;
          };
          const manual = row.source === 'manual';
          // Codes and the source's own name always; the rest only for rows the sync created.
          if (row.external_state_code !== ext.stateCode) set.external_state_code = ext.stateCode;
          if (row.external_district_code !== ext.districtCode)
            set.external_district_code = ext.districtCode;
          if (row.external_complex_code !== ext.complexCode)
            set.external_complex_code = ext.complexCode;
          if (row.complex_name !== d.complexName) set.complex_name = d.complexName;
          if (!manual && !dir.nameTaken(d.state, d.name, row.id)) change('name', d.name, false);
          if (!manual) change('kind', d.kind, false);
          change('district', d.district ?? undefined, manual);
          change('city', d.city ?? undefined, manual);
          change('taluka', d.taluka ?? undefined, manual);
          if (parentValue && parentValue !== row.id) change('parent_court_id', parentValue, manual);
          if (row.sync_misses !== 0) set.sync_misses = 0;
          if (!row.is_active && row.deactivated_by_sync && !locked.has('is_active')) {
            set.is_active = true;
            set.deactivated_by_sync = false;
            report.reactivated += 1;
          }
          if (isMatch) {
            report.matched += 1;
            matched.push({
              id: row.id,
              name: row.name,
              state: row.state,
              source: d.name,
              complexName: d.complexName,
            });
          }
          const meaningful = Object.keys(set).filter((k) => k !== 'sync_misses');
          if (meaningful.length === 0) report.unchanged += 1;
          else report.updated += 1;
          if (trx) {
            await trx
              .updateTable('courts')
              .set({
                ...set,
                last_synced_at: now,
                ...(Object.keys(set).length > 0 && { updated_at: now }),
              })
              .where('id', '=', row.id)
              .execute();
          }
          if (set.name) dir.forget(row);
          Object.assign(row, set);
          dir.put(row);
        }

        // Synced courts of this state the source no longer lists.
        const codes = new Set(unit.codes);
        const known = [...dir.byId.values()].filter(
          (r) =>
            r.source === options.provider.name &&
            r.external_state_code !== null &&
            codes.has(r.external_state_code) &&
            r.is_active,
        );
        const gone = known.filter((r) => !seen.has(r.id));
        if (gone.length > Math.max(MAX_MISSING_MIN, known.length * MAX_MISSING_SHARE)) {
          throw new Error(
            `the source dropped ${gone.length} of ${known.length} courts; state left untouched`,
          );
        }
        for (const r of gone) {
          const misses = r.sync_misses + (options.countMisses === false ? 0 : 1);
          const off =
            misses >= MISSES_BEFORE_DEACTIVATION && !r.admin_locked_fields.includes('is_active');
          if (off) report.deactivated.push(r.name);
          else report.deactivationCandidates.push(r.name);
          if (!trx || (misses === r.sync_misses && !off)) continue;
          await trx
            .updateTable('courts')
            .set({
              sync_misses: misses,
              ...(off && { is_active: false, deactivated_by_sync: true, updated_at: now }),
            })
            .where('id', '=', r.id)
            .execute();
        }
      };

      if (options.apply) await database.transaction().execute((trx) => work(trx));
      else await work(null);
      options.onState?.(report);
      log(
        `${unit.name}: ${report.courts} courts (new ${report.new}, updated ${report.updated}, unchanged ${report.unchanged}, matched ${report.matched})`,
      );
    } catch (err) {
      report.error = (err as Error).message.slice(0, 300);
      options.onState?.(report);
      log(`${unit.name}: FAILED ${report.error}`);
      // A failed apply rolled back; reload so later states see the real directory.
      if (options.apply) {
        dir = new Directory(await loadCourts(database));
      }
    }
  }

  const unmatched = [...dir.byId.values()]
    .filter((r) => r.source === 'manual' && !r.external_state_code)
    .filter((r) => !only || units.some((u) => stateName(u.name) === stateName(r.state)))
    .map((r) => ({ id: r.id, name: r.name, state: r.state, district: r.district }));
  const real = [...matched.map((m) => m.id), ...unmatched.map((u) => u.id)].filter(
    (id) => !id.startsWith(PENDING),
  );
  const usedByUsers = real.length
    ? (
        await sql<{ id: string; name: string; profiles: number; cases: number }>`
          select c.id, c.name,
            (select count(*)::int from advocate_profiles p where p.primary_court_id = c.id) as profiles,
            (select count(*)::int from cases k where k.court_id = c.id) as cases
          from courts c where c.id = any(${real}::uuid[])
        `.execute(database)
      ).rows.filter((r) => r.profiles + r.cases > 0)
    : [];

  const sum = (k: keyof StateReport) =>
    states.reduce((n, s) => n + (typeof s[k] === 'number' ? (s[k] as number) : 0), 0);
  const report: SyncReport = {
    mode: options.apply ? 'apply' : 'dry-run',
    provider: options.provider.name,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    totals: {
      sourceComplexes: sum('sourceComplexes'),
      courts: sum('courts'),
      new: sum('new'),
      updated: sum('updated'),
      unchanged: sum('unchanged'),
      matched: sum('matched'),
      skipped: sum('skipped'),
      reactivated: sum('reactivated'),
      deactivationCandidates: states.reduce((n, s) => n + s.deactivationCandidates.length, 0),
      deactivated: states.reduce((n, s) => n + s.deactivated.length, 0),
      failedStates: states.filter((s) => s.error).length,
    },
    states,
    matching: { matched, unmatched, usedByUsers },
    missingParents: [...missingParents],
    oddities,
  };
  if (options.apply) {
    await insertAudit(database, {
      actorType: 'system',
      actorId: null,
      action: 'courts.sync',
      targetType: 'court',
      targetId: null,
      meta: { provider: report.provider, totals: report.totals },
    });
  }
  return report;
}
