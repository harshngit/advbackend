import type { CourtKind } from '../courts.schemas.js';
import type { SourceComplex, SourceState } from './provider.js';

/**
 * Source tree → our courts (pure, no database). Approved mapping (17 Dec): one complex = one court,
 * judges and courtrooms are not stored, High Court benches are courts under the main High Court,
 * the kind comes from the name and anything unclear is `other`.
 */
export interface CourtDraft {
  /** Same string = same court in every run (one complex code per state). */
  key: string;
  external: { stateCode: string; districtCode: string; complexCode: string | null };
  name: string;
  kind: CourtKind;
  state: string;
  district: string | null;
  city: string | null;
  taluka: string | null;
  complexName: string;
  /** Key of the parent draft (bench → High Court), or the High Court of this state. */
  parent: { key: string } | { highCourtOf: string } | null;
}

export interface Oddity {
  type:
    | 'duplicate'
    | 'test_entry'
    | 'unmapped_district'
    | 'no_court_word'
    | 'no_place'
    | 'vacation_court'
    | 'name_made_unique';
  state: string;
  district: string;
  code: string;
  name: string;
  note?: string;
}

/** States handled together (one transaction): Meghalaya is listed twice by the source. */
export interface SyncUnit {
  code: string;
  codes: string[];
  name: string;
}
const SAME_STATE: Record<string, string> = { MG: 'ML' };
const STATE_NAMES: Record<string, string> = {
  SC: 'Delhi',
  DD: 'Dadra and Nagar Haveli and Daman and Diu',
  AN: 'Andaman and Nicobar Islands',
};

export function syncUnits(states: SourceState[]): SyncUnit[] {
  const units = new Map<string, SyncUnit>();
  for (const s of states) {
    const code = SAME_STATE[s.code] ?? s.code;
    const unit = units.get(code) ?? { code, codes: [], name: STATE_NAMES[code] ?? s.name };
    // The canonical code first: its copy of a complex wins over the duplicate state's.
    if (s.code === code) unit.codes.unshift(s.code);
    else unit.codes.push(s.code);
    units.set(code, unit);
  }
  // High Courts first, so the courts under them find their parent.
  const rank = (u: SyncUnit) => (u.code === 'SC' ? 0 : HIGH_COURT_STATE[u.code] ? 2 : 1);
  return [...units.values()].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** States whose High Court is listed under another state. */
export const HIGH_COURT_STATE: Record<string, string> = {
  AR: 'AS',
  MZ: 'AS',
  NL: 'AS',
  GA: 'MH',
  DD: 'MH',
  LD: 'JK',
  AN: 'WB',
  LW: 'KL',
  PY: 'TN',
  CH: 'PB',
  HR: 'PB',
};
/** States where the parent is a bench listed elsewhere, by its key. */
const BENCH_PARENT: Record<string, string> = { GA: 'MH:HC:5' };
/** Benches that sit in another state than the High Court they are listed under. */
const BENCH_STATE: Record<string, string> = {
  'AS:HC:2': 'Nagaland',
  'AS:HC:3': 'Mizoram',
  'AS:HC:4': 'Arunachal Pradesh',
  'MH:HC:5': 'Goa',
  'WB:HC:4': 'Andaman and Nicobar Islands',
};
/** High Courts the source does not list: our own rows (004 / 019), found by name. */
export const HIGH_COURT_NAMES: Record<string, string> = {
  PB: 'Punjab and Haryana High Court',
  MP: 'Madhya Pradesh High Court',
  OD: 'Orissa High Court',
};
/**
 * Courts we already had whose name the source writes too differently to match by itself. Each was
 * checked by hand (17 Dec): the only district-level court of that complex in that district.
 */
export const KNOWN_COURTS: Record<string, { name: string; state: string }> = {
  'DL:1260009-1': { name: 'Tis Hazari Courts', state: 'Delhi' },
  'DL:1260011-1': { name: 'Saket District Courts', state: 'Delhi' },
  'KA:1030135-3': { name: 'City Civil Court, Bengaluru', state: 'Karnataka' },
};
export const highCourtKey = (unitCode: string) => `${unitCode}:HC`;

// ---------------------------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------------------------

const ACRONYMS = new Set(
  (
    'jmfc cjm acjm cmm acmm jm mm cbi pocso mact ndps cjjd cjsd cj jd sd jcj scj pdj adj sdjm jfcm ' +
    'jfcmc jfmc ftsc ftc rc thc kkd phc rhc dwk jjb acb ni hyd tada mcop nia ic lc dm pc ii iii iv vi vii viii ix xi xii'
  ).split(' '),
);
const SMALL = new Set(['and', 'of', 'the', 'for', 'cum', 'at', 'in', 'to', 'or', 'on']);

function titleCase(text: string): string {
  const letters = text.replace(/[^A-Za-z]/g, '');
  const shouting = letters.replace(/[^A-Z]/g, '').length > letters.length * 0.6;
  return text.replace(/[A-Za-z]+/g, (word, at: number) => {
    const low = word.toLowerCase();
    const before = text[at - 1];
    if (ACRONYMS.has(low) && (shouting || word === word.toUpperCase())) return word.toUpperCase();
    if (low === 's' && before === "'") return 's';
    if (SMALL.has(low) && at > 0) return low;
    const allCaps = word.length > 3 && word === word.toUpperCase();
    if (shouting || allCaps || word === low) return low[0]?.toUpperCase() + low.slice(1);
    return word;
  });
}

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** "Civil Court, MauganjCivil Court, Mauganj" → one half. */
function undouble(text: string): string {
  const all = squash(text);
  if (all.length < 8 || all.length % 2 !== 0) return text;
  const half = all.slice(0, all.length / 2);
  if (half + half !== all) return text;
  let seen = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (/[A-Za-z0-9]/.test(text[i] as string)) seen += 1;
    if (seen === half.length) return text.slice(0, i + 1);
  }
  return text;
}

const COURT_WORD =
  /court|judge|magistrate|tribunal|nyayalaya|jmfc|jfcm|\bcjm\b|mact|bench|board|complex|commission|\bdivision\b|\bdiv\b|\bcivil\b|jcj|ftsc|sdjm|\bcj\b|\bmm\b|munsif/i;
const GENERIC = new Set(
  (
    'the of and for at in a an court courts complex judge judges civil criminal district session sessions ' +
    'senior junior sr jr division div prl principal pr addl additional chief judicial magistrate magistrates ' +
    'first class jmfc jfcm cjm acjm cjjd cjsd mact family labour industrial commercial special fast track ftc ' +
    'juvenile justice board building compound taluka presiding officer cum combined munsiff munsif sub ' +
    'motor accident accidents claims claim tribunal railway small causes city i ii iii iv v vi vii viii ix x 1st 2nd'
  ).split(' '),
);
const words = (s: string) => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];
const isGeneric = (name: string) => words(name).every((w) => GENERIC.has(w) || /^\d+$/.test(w));

/** Display name from the source's name: typos of the common words, cut-off ends, shouting. */
export function cleanName(raw: string, stateCode = ''): string {
  let s = raw.replace(/\s+/g, ' ').trim();
  s = undouble(s);
  // Madhya Pradesh writes the address straight after the name: "…, BhindLahar Road Bhind".
  if (stateCode === 'MP') s = s.split(/(?<=[a-z.])(?=[A-Z][a-z]|A\.B)/)[0] as string;
  s = s
    .replace(/^\d+\)\s*/, '')
    .replace(/([a-z])([A-Z][a-z])/g, '$1 $2')
    .replace(/\s*&\s*/g, ' and ')
    .replace(/\s*,[\s,]*/g, ', ')
    .replace(/\s*\/\s*/g, ' / ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,.-]+|[\s,.-]+$/g, '');
  s = titleCase(s)
    .replace(/\b(?:Distt?|Distirct)\b\.? ?/g, 'District ')
    .replace(/\bAddl?\b\.? ?/g, 'Additional ')
    .replace(/\bPrl?\b\.? ?/g, 'Principal ')
    .replace(/\bSesion\b/g, 'Session')
    .replace(/\bCivi?\b(?= (?:and|Court))/g, 'Civil')
    .replace(/ +(?=[,)]|$)/g, '')
    .replace(/\bSpl\b\.?/g, 'Special')
    .replace(/\b(?:Indl)\b/g, 'Industrial')
    .replace(/\bCri(?:m)?\b\.?/g, 'Criminal')
    .replace(/\bCts?\b\.?|\bCourtt?\b|\bCou?r?$/g, 'Court')
    .replace(/\b(?:Jude|Jugde)\b/g, 'Judge')
    .replace(/\bMajistrate\b/g, 'Magistrate')
    .replace(/\bMun[is]+ff?\b|\bMusiff\b|\bMunisff\b/g, 'Munsiff')
    .replace(/\bJuvanile\b/g, 'Juvenile')
    .replace(/\bCo ?op\b|\bCoop\b|\bCo-operative\b/g, 'Cooperative')
    .replace(/\bHYD\b|\bHyd\b/g, 'Hyderabad')
    .replace(/\bDistrict (?:and )?Sessions?\b/g, 'District and Sessions')
    .replace(/\bDistrict and (?:Addl|Additional) Sessions?\b/g, 'District and Additional Sessions')
    .replace(/\bMM Court\b/g, 'Metropolitan Magistrate Court')
    .replace(/\bCMM Court\b/g, 'Chief Metropolitan Magistrate Court')
    .replace(/\bIC and LC\b/g, 'Industrial and Labour Court');
  // Cut off at 35 characters by the source: "…, Civil and Criminal", "…, Civil and Criminal C".
  s = s.replace(
    /\b((?:Civil and Criminal|District and(?: Additional)? Sessions|Industrial and Labour|Cooperative Appellate))(?: C)?$/,
    '$1 Court',
  );
  // "Pune, Family Court" → "Family Court, Pune" (the way our courts are already written).
  const swap = /^([^,]+), (.+)$/.exec(s);
  if (swap && !COURT_WORD.test(swap[1] as string) && COURT_WORD.test(swap[2] as string)) {
    s = `${swap[2]}, ${swap[1]}`;
  }
  // "Solapur Family Court"-style names keep their order. Only a place or address: say what it is.
  if (!COURT_WORD.test(s)) s = `Court Complex, ${s}`;
  return s.slice(0, 180);
}

const ALIAS: Record<string, string> = {
  session: 'sessions',
  courts: 'court',
  judges: 'judge',
  munsif: 'munsiff',
};
const STOP = new Set(['the', 'of', 'for', 'and', 'state', 'at', 'cum', 'complex']);
/** Order- and spelling-independent form: "Pune, Dist & Session Court" = "District and Sessions Court, Pune". */
export function nameKey(name: string): string {
  return words(cleanName(name))
    .filter((w) => !STOP.has(w))
    .map((w) => ALIAS[w] ?? w)
    .sort()
    .join(' ');
}

const DISTRICT_NAME =
  /(?=.*(?:court|judge))(?:\bdistrict (?!muns|magistrate)|\bpdj\b|\badj\b)|\bdj (?:div|court)|\bpdsj\b|additional district complex|city civil/;
const SPECIAL =
  /special (?:\w+ )?(?:court|judge)|\bpocso\b|\bcbi\b|bomb blast|\bndps\b|atrocit|\bacb\b|\bsc ?st\b|marad|puttingal|mahila|\btorts\b|economic offen[cs]e/;

/**
 * First match wins: what the court is for (family, labour, …), then district / sessions / civil /
 * magistrate, then the building when the name says nothing else. High Courts never come from here:
 * an "Old High Court Complex" among the district courts is not one.
 */
const KIND_RULES: [CourtKind, RegExp][] = [
  ['consumer_commission', /consumer/],
  ['family_court', /^(?!.*(?:\bdistrict (?:and|court|judge)|\badj\b)).*family/],
  ['labour_industrial', /\blabour|industrial/],
  ['cooperative', /co-?operative|\bco ?op\b/],
  ['small_causes', /small ?causes/],
  ['commercial', /commercial|\bcomm court/],
  ['juvenile_justice_board', /juvenile|\bjj ?b\b|\bjj board/],
  ['gram_nyayalaya', /\bgrama? ?(?:nyay\w*|nayalya)|\bgraman\w*yalaya|^nyayalaya/],
  ['fast_track', /fast ?track|\bftsc?\b|\bftc\b/],
  ['railway', /(?<!chandur )railway(?! kodur)/],
  ['district_court', DISTRICT_NAME],
  ['special_court', SPECIAL],
  ['tribunal', /^(?!.*court complex).*(?:tribunal|\bmact\b)/],
  ['sessions_court', /session/],
  // Civil courts: the division from the name, else a plain civil court.
  [
    'civil_judge_senior',
    /senior division|\bsr\.? ?div|senior civil|civil judge,? senior|\bcjsd\b|\bscj\b|\bsub ?court|\bsub judge|\bsubordinate (?:judge|court)/,
  ],
  [
    'civil_judge_junior',
    /junior division|\bdm (?:cum|and) jm\b|\bjr\.? ?div|junior civil|\bcjjd\b|\b[ap]?jcj\b|\bcj ?jd\b|munsi|civil judge (?:and|cum) jmfc|(?:jmfc|jfcm|judicial magistrate first class|judicial magistrate 1st class) (?:and |cum[- ]?)+civil/,
  ],
  ['civil_court', /\bcivil\b/],
  [
    'magistrate_court',
    /magistrate|\bjmfc\b|\ba?jfcmc?\b|\ba?cjm\b|\bsdjm\b|\bjfmc\b|\bc?mm courts?\b|criminal court/,
  ],
  [
    'court_complex',
    /complex|comb\w+ courts?|court cent(?:er|re)|judicial courts?|taluka court|integrated courts?|compex/,
  ],
];

export function kindOf(name: string): CourtKind {
  // "J.M.F.C" / "C M M" / "JFCM2" → "jmfc" / "cmm" / "jfcm 2".
  const n = name
    .toLowerCase()
    .replace(/\b(?:[a-z][. ]){1,4}[a-z]\b\.?/g, (x) => x.replace(/[. ]/g, ''))
    .replace(/\b(jfcm|jmfc)(?=\d|i+\b)/g, '$1 ')
    .replace(/magistate/g, 'magistrate');
  if (/high court|supreme court/.test(n)) return /complex/.test(n) ? 'court_complex' : 'other';
  return KIND_RULES.find(([, re]) => re.test(n))?.[0] ?? 'other';
}

// ---------------------------------------------------------------------------------------------
// Districts
// ---------------------------------------------------------------------------------------------

/** Not districts but groups of courts: the real district comes from the place in the name. */
const PSEUDO_DISTRICT =
  /famil|industrial|school tribunal|cooperative|cmm|city civil court|small causes|motor accident|\b[jk]hadc\b/i;

/** Place in a pseudo-district name → real district (and city when it is not the place itself). */
const PLACES: Record<string, [district: string, city?: string]> = {
  alibag: ['Raigad'],
  mahad: ['Raigad'],
  kopargaon: ['Ahmednagar'],
  shrirampur: ['Ahmednagar'],
  belapur: ['Thane', 'Navi Mumbai'],
  swarget: ['Pune', 'Pune'],
  buldana: ['Buldhana', 'Buldhana'],
  buldhana: ['Buldhana'],
  bandra: ['Mumbai Suburban', 'Mumbai'],
  andheri: ['Mumbai Suburban', 'Mumbai'],
  borivali: ['Mumbai Suburban', 'Mumbai'],
  kurla: ['Mumbai Suburban', 'Mumbai'],
  mulund: ['Mumbai Suburban', 'Mumbai'],
  vikhroli: ['Mumbai Suburban', 'Mumbai'],
  'vile parle': ['Mumbai Suburban', 'Mumbai'],
  dindoshi: ['Mumbai Suburban', 'Mumbai'],
  'ballard estate': ['Mumbai City', 'Mumbai'],
  'cst mumbai': ['Mumbai City', 'Mumbai'],
  dadar: ['Mumbai City', 'Mumbai'],
  dongari: ['Mumbai City', 'Mumbai'],
  esplanade: ['Mumbai City', 'Mumbai'],
  girgaon: ['Mumbai City', 'Mumbai'],
  sewree: ['Mumbai City', 'Mumbai'],
  'dhobi talao': ['Mumbai City', 'Mumbai'],
  mumbai: ['Mumbai City', 'Mumbai'],
  jowai: ['West Jaintia Hills'],
  shillong: ['East Khasi Hills'],
};

const REAL_DISTRICT: Record<string, string> = {
  'TS:hyderabad ccc': 'Hyderabad',
  'RJ:jaipur metro i': 'Jaipur',
  'RJ:jaipur metro ii': 'Jaipur',
  'RJ:jaipur district': 'Jaipur',
  'RJ:jodhpur metro': 'Jodhpur',
  'RJ:jodhpur district': 'Jodhpur',
  'RJ:merta nagaur': 'Nagaur',
};

function cleanDistrict(stateCode: string, raw: string): string {
  const text = raw.replace(/\s+/g, ' ').trim();
  const real = REAL_DISTRICT[`${stateCode}:${text.toLowerCase()}`];
  if (real) return real;
  // "Surguja at Ambikapur": the district, then where its court sits.
  const name = titleCase(text.replace(/ at .+$/i, ''));
  return stateCode === 'DL' && !/delhi|shahdara/i.test(name) ? `${name} Delhi` : name;
}

function placeIn(text: string, places: string[]): string | undefined {
  const low = ` ${words(text).join(' ')} `;
  return places.filter((p) => low.includes(` ${p} `)).sort((a, b) => b.length - a.length)[0];
}

/** The town when the name says it plainly: the last part of "Civil Court, Baramati". */
function cityIn(name: string): string | null {
  const last = /, ([A-Za-z][A-Za-z .]{2,40}?)(?: \(Taluka\))?$/.exec(name)?.[1];
  if (!last || COURT_WORD.test(last) || isGeneric(last)) return null;
  return /road|near|stand|nagar$|bhavan|building|hall|district|authority|act\b|floor/i.test(last)
    ? null
    : last;
}

// ---------------------------------------------------------------------------------------------
// One state
// ---------------------------------------------------------------------------------------------

/** "Bench at Nagpur" of Bombay High Court → "Bombay High Court, Nagpur Bench". */
function benchName(highCourt: string, raw: string): { name: string; city: string | null } {
  const wing = /^(\w+) Wing$/i.exec(raw.trim());
  if (wing)
    return { name: `${highCourt}, ${titleCase(raw.trim())}`, city: titleCase(wing[1] as string) };
  const text = cleanName(raw);
  const at = /^(?:High Court )?Bench at (.+)$/i.exec(text);
  if (at) return { name: `${highCourt}, ${at[1]} Bench`, city: at[1] as string };
  const own = /^(.+ High Court) (\w+) Bench$/.exec(text);
  if (own) return { name: `${own[1]}, ${own[2]} Bench`, city: own[2] as string };
  if (/high court/i.test(text)) {
    return { name: text, city: /^(\w+) Bench of /.exec(text)?.[1] ?? null };
  }
  const city =
    /^(\w+) (?:Bench|Wing)$/.exec(text)?.[1] ?? /Circuit Bench at (.+)$/i.exec(text)?.[1];
  return { name: `${highCourt}, ${text}`, city: city ?? null };
}

const codeOrder = (a: string, b: string) => {
  // The complex itself (1040018) before its parts (1040018-5).
  const [a1, a2] = a.split('-').map(Number) as [number, number?];
  const [b1, b2] = b.split('-').map(Number) as [number, number?];
  return a1 - b1 || (a2 ?? -1) - (b2 ?? -1) || a.localeCompare(b);
};

export function mapUnit(
  unit: SyncUnit,
  complexes: SourceComplex[],
): { drafts: CourtDraft[]; oddities: Oddity[]; skipped: number } {
  const drafts: CourtDraft[] = [];
  const oddities: Oddity[] = [];
  const odd = (type: Oddity['type'], c: SourceComplex, note?: string) =>
    oddities.push({
      type,
      state: unit.name,
      district: c.districtName,
      code: c.complexCode,
      name: c.complexName,
      ...(note && { note }),
    });

  if (unit.code === 'SC') {
    const c = complexes[0];
    if (c) {
      drafts.push({
        key: 'SC',
        external: { stateCode: c.stateCode, districtCode: c.districtCode, complexCode: null },
        name: 'Supreme Court of India',
        kind: 'supreme_court',
        state: unit.name,
        district: 'New Delhi',
        city: 'New Delhi',
        taluka: null,
        complexName: c.complexName,
        parent: null,
      });
    }
    return { drafts, oddities, skipped: Math.max(0, complexes.length - 1) };
  }

  // --- High Court: one main row, its benches under it ---
  const hc = complexes.filter((c) => c.districtCode === 'HC');
  if (hc[0]) {
    const main = cleanName(hc[0].districtName);
    const principal = hc.filter(
      (c) =>
        hc.length === 1 ||
        /principal/i.test(c.complexName) ||
        nameKey(c.complexName) === nameKey(`${main.split(' ')[0]} Bench`),
    );
    const isMain = principal.length === 1 ? principal[0] : undefined;
    const key = highCourtKey(unit.code);
    drafts.push({
      key,
      external: { stateCode: hc[0].stateCode, districtCode: 'HC', complexCode: null },
      name: main,
      kind: 'high_court',
      state: unit.name,
      district: null,
      city: null,
      taluka: null,
      complexName: isMain?.complexName ?? main,
      parent: null,
    });
    for (const c of hc) {
      if (c === isMain) continue;
      const bench = benchName(main, c.complexName);
      const benchKey = `${key}:${c.complexCode}`;
      drafts.push({
        key: benchKey,
        external: { stateCode: c.stateCode, districtCode: 'HC', complexCode: c.complexCode },
        name: bench.name,
        kind: 'high_court',
        state: BENCH_STATE[benchKey] ?? unit.name,
        district: null,
        city: bench.city,
        taluka: null,
        complexName: c.complexName,
        parent: { key },
      });
    }
  }

  // --- Everything else: one complex = one court ---
  const parent = BENCH_PARENT[unit.code]
    ? { key: BENCH_PARENT[unit.code] as string }
    : { highCourtOf: HIGH_COURT_STATE[unit.code] ?? unit.code };
  const districtNames = complexes
    .filter((c) => c.districtCode !== 'HC' && !PSEUDO_DISTRICT.test(c.districtName))
    .map((c) => cleanDistrict(c.stateCode, c.districtName));
  const places = [
    ...new Set([...Object.keys(PLACES), ...districtNames.map((d) => d.toLowerCase())]),
  ];

  const sorted = complexes
    .filter((c) => c.districtCode !== 'HC')
    .map((c, i) => ({ c, i, state: unit.codes.indexOf(c.stateCode) }))
    .sort((a, b) => a.state - b.state || codeOrder(a.c.complexCode, b.c.complexCode) || a.i - b.i)
    .map((x) => x.c);
  const seenCode = new Map<string, SourceComplex>();
  const seenName = new Map<string, SourceComplex>();
  const rows: { c: SourceComplex; draft: CourtDraft }[] = [];
  let skipped = 0;
  for (const c of sorted) {
    if (/\btest establishment\b/i.test(c.complexName)) {
      odd('test_entry', c, 'left out');
      skipped += 1;
      continue;
    }
    // Sits only in the holidays, next to the real court: nobody picks it.
    if (/vacation/i.test(c.complexName)) {
      odd('vacation_court', c, 'left out');
      skipped += 1;
      continue;
    }
    const twin = seenCode.get(c.complexCode);
    if (twin) {
      odd('duplicate', c, `same code as "${twin.complexName}" (${twin.districtName})`);
      skipped += 1;
      continue;
    }
    seenCode.set(c.complexCode, c);

    let name = cleanName(c.complexName, c.stateCode);
    let district: string | null = null;
    let city = cityIn(name);
    if (PSEUDO_DISTRICT.test(c.districtName)) {
      const place = placeIn(c.complexName, places);
      const known = place ? PLACES[place] : undefined;
      if (place) {
        district = known?.[0] ?? titleCase(place);
        city = known ? (known[1] ?? titleCase(place)) : titleCase(place);
      } else odd('unmapped_district', c);
    } else district = cleanDistrict(c.stateCode, c.districtName);
    const taluka = /([A-Za-z.() ]+?) \(Taluka\)/.exec(name)?.[1]?.trim() ?? null;

    if (isGeneric(name) && district) {
      odd('no_place', c, 'district added to the name');
      name = `${name}, ${district}`;
    } else if (name.startsWith('Court Complex, ') && !/complex/i.test(c.complexName)) {
      odd('no_court_word', c, `shown as "${name}"`);
    }

    // The same court listed twice in one district (a complex and its only court, usually).
    const sameName = isGeneric(cleanName(c.complexName, c.stateCode))
      ? null
      : `${district ?? ''}|${nameKey(name)}`;
    const first = sameName ? seenName.get(sameName) : undefined;
    if (first) {
      odd('duplicate', c, `same name as ${first.complexCode}`);
      skipped += 1;
      continue;
    }
    if (sameName) seenName.set(sameName, c);

    rows.push({
      c,
      draft: {
        key: `${unit.code}:${c.complexCode}`,
        external: {
          stateCode: c.stateCode,
          districtCode: c.districtCode,
          complexCode: c.complexCode,
        },
        name,
        kind: kindOf(name),
        state: unit.name,
        district,
        city,
        taluka,
        complexName: c.complexName,
        parent,
      },
    });
  }

  // --- (name, state) is unique: same names get the district, then the code ---
  const low = (d: CourtDraft) => d.name.toLowerCase();
  const tally = () => {
    const n = new Map<string, number>();
    for (const { draft } of rows) n.set(low(draft), (n.get(low(draft)) ?? 0) + 1);
    return n;
  };
  for (const step of ['district', 'code'] as const) {
    const counts = tally();
    for (const { c, draft } of rows) {
      if ((counts.get(low(draft)) ?? 0) < 2) continue;
      if (step === 'district') {
        if (draft.district && !low(draft).includes(draft.district.toLowerCase())) {
          draft.name = `${draft.name}, ${draft.district}`;
        }
      } else {
        draft.name = `${draft.name} (${c.complexCode})`;
        odd('name_made_unique', c, `shown as "${draft.name}"`);
      }
    }
  }
  return { drafts: [...drafts, ...rows.map((r) => r.draft)], oddities, skipped };
}
