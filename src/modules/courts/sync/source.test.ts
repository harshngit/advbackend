import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createEcourtsClient,
  EcourtsApiError,
  EcourtsPathBlockedError,
  readTokenFile,
  structurePaths,
} from './ecourtsindia.client.js';
import { cleanName, kindOf, mapUnit, nameKey, syncUnits } from './mapping.js';
import {
  CacheMissError,
  createCsvProvider,
  createEcourtsProvider,
  type SourceComplex,
} from './provider.js';

const TOKEN = 'test-token-test-token-test';
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe('eCourtsIndia client: free court-structure endpoints only', () => {
  const ROOT = '/api/partner/causelist/court-structure';

  it('refuses every other path before any network call', async () => {
    const fetch = vi.fn();
    const client = createEcourtsClient({ token: TOKEN, fetch });
    for (const path of [
      '/api/partner/search',
      '/api/partner/case/MHPU010000012020',
      '/api/partner/case/MHPU010000012020/refresh',
      '/api/partner/case/MHPU010000012020/orders',
      '/api/partner/causelist/search',
      '/api/partner/causelist',
      '/api/partner/acts',
      '/api/partner/fir',
      '/api/partner/legal-check',
      ROOT,
      `${ROOT}/states/`,
      `${ROOT}/states?x=1`,
      `${ROOT}/states/MH`,
      `${ROOT}/states/../search/districts`,
      `${ROOT}/states/MH/districts/25/complexes/1/courts/1`,
      `${ROOT}/states\n/api/partner/search`,
      `https://evil.example${ROOT}/states`,
      `//evil.example${ROOT}/states`,
    ]) {
      await expect(client.get(path), path).rejects.toBeInstanceOf(EcourtsPathBlockedError);
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(client.requests).toBe(0);
  });

  it('allows exactly the four structure paths, GET, no redirects', async () => {
    const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) => ok([]));
    const client = createEcourtsClient({
      token: TOKEN,
      fetch: fetch as unknown as typeof globalThis.fetch,
      minGapMs: 0,
    });
    for (const p of [
      structurePaths.states(),
      structurePaths.districts('MH'),
      structurePaths.complexes('MH', '25'),
      structurePaths.courts('MH', '25', '1010001-2'),
    ]) {
      await client.get(p);
    }
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', redirect: 'error' });
  });

  it('keeps 500 ms between requests, retries 429 / 5xx with backoff, gives up on 4xx', async () => {
    let t = 0;
    const sleeps: number[] = [];
    const base = {
      token: TOKEN,
      now: () => t,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        t += ms;
      },
    };
    const paced = createEcourtsClient({ ...base, fetch: async () => ok([]) });
    await Promise.all([1, 2, 3].map(() => paced.get(structurePaths.states())));
    expect(sleeps).toEqual([500, 500]);

    t += 10_000;
    const answers = [
      new Response('', { status: 429, headers: { 'retry-after': '7' } }),
      new Response('', { status: 503 }),
      ok(['done']),
    ];
    sleeps.length = 0;
    const flaky = createEcourtsClient({ ...base, fetch: async () => answers.shift() as Response });
    expect(await flaky.get(structurePaths.states())).toEqual(['done']);
    expect(sleeps).toEqual([7000, 2000]);

    const denied = createEcourtsClient({
      ...base,
      fetch: async () => new Response('', { status: 403 }),
    });
    const err = await denied.get(structurePaths.states()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EcourtsApiError);
    expect(String(err)).not.toContain(TOKEN);
    expect(denied.requests).toBe(1);
  });
});

describe('provider', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'asos-courts-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('saves raw answers, resumes an unfinished run, fetches again after a finished one', async () => {
    const answers: Record<string, unknown> = {
      [structurePaths.states()]: [{ state: 'GA', stateName: 'Goa' }],
      [structurePaths.districts('GA')]: [{ districtCode: 1, districtName: 'North Goa' }],
      [structurePaths.complexes('GA', '1')]: [
        { courtComplexCode: '1300011', courtComplexName: 'Bicholim, Civil and Criminal Court' },
      ],
    };
    const get = vi.fn(async (p: string) => answers[p]);
    const make = () => createEcourtsProvider({ client: { get, requests: 0 }, cacheDir: dir });
    const first = make();
    await first.states();
    expect(await first.complexes('GA')).toHaveLength(1);
    expect(get).toHaveBeenCalledTimes(3);
    const resumed = make();
    await resumed.states();
    await resumed.complexes('GA');
    expect(get).toHaveBeenCalledTimes(3);
    resumed.finish();
    await new Promise((r) => setTimeout(r, 5));
    await make().states();
    expect(get).toHaveBeenCalledTimes(4);

    const cached = createEcourtsProvider({ client: null, cacheDir: dir });
    expect(await cached.complexes('GA')).toHaveLength(1);
    await expect(cached.complexes('MH')).rejects.toBeInstanceOf(CacheMissError);
  });

  it('reads the same structure from a CSV', async () => {
    const csv = createCsvProvider(
      'state_code,state_name,district_code,district_name,complex_code,complex_name\n' +
        'GA,Goa,1,North Goa,1300011,"Bicholim, Civil and Criminal Court"\n',
    );
    expect(await csv.states()).toEqual([{ code: 'GA', name: 'Goa' }]);
    expect(await csv.complexes('GA')).toHaveLength(1);
  });

  it('a bad token file never shows its content', () => {
    const file = join(dir, 'token.txt');
    writeFileSync(file, 'short-secret');
    expect(() => readTokenFile(file)).toThrow(/one token on one line/);
    expect(() => readTokenFile(file)).not.toThrow(/short-secret/);
  });
});

const complex = (
  stateCode: string,
  districtCode: string,
  districtName: string,
  complexCode: string,
  complexName: string,
): SourceComplex => ({ stateCode, districtCode, districtName, complexCode, complexName });

describe('mapping', () => {
  it.each([
    ['Pune, District and Sessions Court', '', 'District and Sessions Court, Pune'],
    ['Nandurbar, Dist and Session Court', '', 'District and Sessions Court, Nandurbar'],
    ['Civil Court,MauganjCivil Court, Mauganj', 'MP', 'Civil Court, Mauganj'],
    ['District & Sessions Court BhindLahar Road Bhind', 'MP', 'District and Sessions Court Bhind'],
    ['PRL. CIVIL JUDGE AND JMFC, HONAVAR', 'KA', 'Principal Civil Judge and JMFC, Honavar'],
    ['Kalmeshwar, Civil and Criminal Cour', 'MH', 'Civil and Criminal Court, Kalmeshwar'],
    ['OLPAD, SURAT', 'GJ', 'Court Complex, Olpad, Surat'],
  ])('name: %s', (raw, state, want) => expect(cleanName(raw, state)).toBe(want));

  it.each([
    ['District and Sessions Court, Pune', 'district_court'],
    ['Civil Judge Senior Division, Banki', 'civil_judge_senior'],
    ['Senior Civil Judge and JMFC, Haliyal', 'civil_judge_senior'],
    ['Civil Judge Junior Division, Kokrajhar', 'civil_judge_junior'],
    ['Civil Judge and JMFC, Muddebihal', 'civil_judge_junior'],
    ['Munsiff Court Kothamangalam', 'civil_judge_junior'],
    ['DM cum JM Court, Pallavaram', 'civil_judge_junior'],
    ['Civil and Criminal Court, Saoner', 'civil_court'],
    ['Chief Judicial Magistrate, Raipur', 'magistrate_court'],
    ['Family Court, Pune', 'family_court'],
    ['Motor Accident Claims Tribunal, Mumbai', 'tribunal'],
    ['J.M.F.C Court Digapahandi', 'magistrate_court'],
    ['Gaya DJ Div', 'district_court'],
    ['PJCJ Court Complex, Kurnool', 'civil_judge_junior'],
    ['Old High Court Complex', 'court_complex'],
    ['Court Complex, Hosdurg', 'court_complex'],
    ['Combined Courts, Dharmapuri', 'court_complex'],
    ['Combied Courts, Arni', 'court_complex'],
    ['Judicial Complex, Samrala', 'court_complex'],
    ['Court Centre, Chavara', 'court_complex'],
    ['Taluka Court, Mandal', 'court_complex'],
    ['Commercial Court, Pala', 'commercial'],
    ['FTSC, Aluva', 'fast_track'],
    ['Fast Track Special Court POCSO, Thalassery', 'fast_track'],
    ['JJ Board Patna City', 'juvenile_justice_board'],
    ['JJB Court Complex Rajsamand', 'juvenile_justice_board'],
    ['Juvenile Court Aurangabad', 'juvenile_justice_board'],
    ['Industrial and Labour Court, Pune', 'labour_industrial'],
    ['Gram Nyayalaya, Vadavucode', 'gram_nyayalaya'],
    ['Grama Nyayalaya Ponnani Edappal', 'gram_nyayalaya'],
    ['Gramnyayalaya Irikkur', 'gram_nyayalaya'],
    ['Gramanyayalaya, Payam', 'gram_nyayalaya'],
    ['Gramnayalya Complex', 'gram_nyayalaya'],
    ['Small Causes Court, Bandra', 'small_causes'],
    ['Co-Operative Court, Nagpur', 'cooperative'],
    ['CBI Court, Visakhapatnam', 'special_court'],
    ['Pocso Court Complex, Eluru', 'special_court'],
    ['Bomb Blast Court, Poonamallee', 'special_court'],
    ['Railway Court, Kalyan', 'railway'],
    ['Civil and Criminal Court, Chandur Railway', 'civil_court'],
    ['Court of Junior Civil Judge, Railway Kodur', 'civil_judge_junior'],
    ['Dehri Court', 'other'],
  ])('kind: %s → %s', (name, kind) => expect(kindOf(name)).toBe(kind));

  it('the same court written two ways has one key', () => {
    expect(nameKey('Pune, Dist & Session Court')).toBe(
      nameKey('District and Sessions Court, Pune'),
    );
    expect(nameKey('JFCM 4 Thrissur')).not.toBe(nameKey('JFCM 7 Thrissur'));
  });

  it('Meghalaya MG + ML is one state; duplicates, test and vacation courts are left out', () => {
    const units = syncUnits([
      { code: 'MG', name: 'Meghalaya' },
      { code: 'ML', name: 'Meghalaya' },
      { code: 'GA', name: 'Goa' },
    ]);
    expect(units.map((u) => u.codes)).toEqual([['ML', 'MG'], ['GA']]);
    const out = mapUnit(units[0]!, [
      complex('MG', '5', 'East Khasi Hills', '1210002', 'District Court Complex Shillong'),
      complex('ML', '1', 'East Khasi Hills', '1210002', 'District Court Complex Shillong'),
      complex('MG', '9', 'KHADC Court', '1210050', 'KHADC Court Complex, Shillong'),
      complex('MG', '5', 'East Khasi Hills', '1210099', 'Test Establishment, Shillong'),
      complex('MG', '5', 'East Khasi Hills', '1210098', 'VACATION COURT, SHILLONG'),
    ]);
    expect(out.drafts.map((d) => [d.external.stateCode, d.district])).toEqual([
      ['ML', 'East Khasi Hills'],
      ['MG', 'East Khasi Hills'],
    ]);
    expect(out.skipped).toBe(3);
  });

  it('pseudo-districts get the real district and city; unknown places are reported', () => {
    const out = mapUnit({ code: 'MH', codes: ['MH'], name: 'Maharashtra' }, [
      complex('MH', '42', 'Maharashtra Family Courts', '1', 'Bandra, Family Court'),
      complex('MH', '40', 'Maharashtra Industrial and Lab', '2', 'Mahad, Labour Court'),
      complex('MH', '42', 'Maharashtra Family Courts', '3', 'Atlantis, Family Court'),
    ]);
    expect(out.drafts.map((d) => d.district)).toEqual(['Mumbai Suburban', 'Raigad', null]);
    expect(out.drafts[0]?.city).toBe('Mumbai');
    expect(out.oddities.filter((o) => o.type === 'unmapped_district')).toHaveLength(1);
  });
});
