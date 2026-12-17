import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { parseCsv } from '../../../lib/csv.js';
import { structurePaths, type EcourtsClient } from './ecourtsindia.client.js';

/** Where the court structure comes from: `ecourtsindia` (API) or `csv` (a file by hand). */
export interface SourceState {
  code: string;
  name: string;
}
export interface SourceComplex {
  stateCode: string;
  districtCode: string;
  districtName: string;
  complexCode: string;
  complexName: string;
}
export interface CourtStructureProvider {
  readonly name: 'ecourtsindia' | 'csv';
  states(): Promise<SourceState[]>;
  /** Every complex of a state. Throws when any part is missing: a half state is never synced. */
  complexes(stateCode: string): Promise<SourceComplex[]>;
}

const code = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .pipe(z.string().regex(/^[A-Za-z0-9_-]{1,40}$/));
const name = z
  .string()
  .transform((v) => v.replace(/\s+/g, ' ').trim())
  .pipe(z.string().min(1).max(300));
const statesBody = z.array(z.object({ state: code, stateName: name }));
const districtsBody = z.array(z.object({ districtCode: code, districtName: name }));
const complexesBody = z.array(z.object({ courtComplexCode: code, courtComplexName: name }));

export class CacheMissError extends Error {
  constructor(file: string) {
    super(`Not in the cache: ${file}. Run without --from-cache first.`);
    this.name = 'CacheMissError';
  }
}

interface RunFile {
  startedAt: string;
  finishedAt: string | null;
}

/** An unfinished run younger than this is resumed (its files are reused); older ones start over. */
const RESUME_WITHIN_MS = 24 * 3600_000;

/**
 * Raw responses on disk, one file per request. `client: null` = cache only (--from-cache). With a
 * client, only files saved by the current (resumed) run are reused; everything else is fetched.
 */
export function createEcourtsProvider(options: {
  client: EcourtsClient | null;
  cacheDir: string;
  now?: () => number;
}): CourtStructureProvider & { finish(): void } {
  const { client, cacheDir } = options;
  const now = options.now ?? Date.now;
  const runFile = join(cacheDir, 'run.json');
  let runStart = 0;

  function save(file: string, value: unknown) {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(value));
    renameSync(tmp, file); // never leaves half a file behind
  }
  const read = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as unknown;

  if (client) {
    const last = existsSync(runFile) ? (read(runFile) as RunFile) : null;
    const resumable =
      last && !last.finishedAt && now() - Date.parse(last.startedAt) < RESUME_WITHIN_MS;
    runStart = resumable ? Date.parse(last.startedAt) : now();
    if (!resumable) {
      save(runFile, { startedAt: new Date(runStart).toISOString(), finishedAt: null });
    }
  }

  async function load(file: string, path: string): Promise<unknown> {
    const full = join(cacheDir, file);
    if (existsSync(full)) {
      const cached = read(full) as { fetchedAt: string; body: unknown };
      if (!client || Date.parse(cached.fetchedAt) >= runStart) return cached.body;
    }
    if (!client) throw new CacheMissError(file);
    const body = await client.get(path);
    save(full, { fetchedAt: new Date(now()).toISOString(), path, body });
    return body;
  }

  return {
    name: 'ecourtsindia',
    async states() {
      const body = statesBody.parse(await load('states.json', structurePaths.states()));
      return body.map((s) => ({ code: s.state, name: s.stateName }));
    },
    async complexes(stateCode) {
      const districts = districtsBody.parse(
        await load(`${stateCode}/districts.json`, structurePaths.districts(stateCode)),
      );
      const out: SourceComplex[] = [];
      for (const d of districts) {
        const rows = complexesBody.parse(
          await load(
            `${stateCode}/complexes-${d.districtCode}.json`,
            structurePaths.complexes(stateCode, d.districtCode),
          ),
        );
        for (const c of rows) {
          out.push({
            stateCode,
            districtCode: d.districtCode,
            districtName: d.districtName,
            complexCode: c.courtComplexCode,
            complexName: c.courtComplexName,
          });
        }
      }
      return out;
    },
    /** Marks the run complete, so the next one fetches everything again. */
    finish() {
      if (!client) return;
      save(runFile, {
        startedAt: new Date(runStart).toISOString(),
        finishedAt: new Date(now()).toISOString(),
      });
    },
  };
}

const CSV_COLUMNS = [
  'state_code',
  'state_name',
  'district_code',
  'district_name',
  'complex_code',
  'complex_name',
];

/** The same structure from a CSV file (a fallback when the API is not available). */
export function createCsvProvider(text: string): CourtStructureProvider {
  const { records } = parseCsv(text, {
    required: CSV_COLUMNS,
    allowed: CSV_COLUMNS,
    maxRows: 50_000,
  });
  const states = new Map<string, string>();
  const rows = records.map((r): SourceComplex => {
    const v = r.values;
    const row = {
      stateCode: code.parse(v.state_code),
      districtCode: code.parse(v.district_code),
      districtName: name.parse(v.district_name),
      complexCode: code.parse(v.complex_code),
      complexName: name.parse(v.complex_name),
    };
    states.set(row.stateCode, name.parse(v.state_name));
    return row;
  });
  return {
    name: 'csv',
    states: async () => [...states].map(([c, n]) => ({ code: c, name: n })),
    complexes: async (stateCode) => rows.filter((r) => r.stateCode === stateCode),
  };
}
