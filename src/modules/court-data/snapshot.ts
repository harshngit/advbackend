import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * Case Detail (GET /api/partner/case/{cnr}, Part B) → our normalised "From court" data.
 * Party arrays are plain strings; orders use judgmentOrders[]/interimOrders[].orderUrl (the bare
 * filename) — never files.files[].pdfFile. Unknown / odd values become null, never an error.
 */
export const COURT_SOURCE_LABEL = 'eCourts (via eCourtsIndia)';

/** CNR: 16 chars, 4 letters + 12 digits (Part A A4). Spaces / dashes removed, upper-cased. */
export const courtCnr = z
  .string()
  .max(40)
  .transform((v) => v.replace(/[\s-]/g, '').toUpperCase())
  .pipe(
    z
      .string()
      .regex(/^[A-Z]{4}[0-9]{12}$/, 'A CNR is 4 letters and 12 digits, e.g. DLND020047882015.'),
  );

const str = (v: unknown, max = 500): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim();
  return s === '' ? null : s.slice(0, max);
};
const date = (v: unknown): string | null => {
  const s = typeof v === 'string' ? v.slice(0, 10) : null;
  return s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
};
const strings = (v: unknown, max = 50): string[] =>
  Array.isArray(v)
    ? v
        .map((x) => str(x, 300))
        .filter((x): x is string => x !== null)
        .slice(0, max)
    : [];
const objects = (v: unknown, max = 500): Record<string, unknown>[] =>
  Array.isArray(v)
    ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object').slice(0, max)
    : [];

export interface CourtHearing {
  date: string | null;
  nextDate: string | null;
  purpose: string | null;
  judge: string | null;
}
export interface CourtOrderRef {
  kind: 'judgment' | 'interim';
  date: string | null;
  title: string | null;
  filename: string;
}
export interface CourtData {
  cnr: string;
  title: string;
  establishmentCode: string;
  courtComplexCode: string | null;
  state: string | null;
  stateCode: string | null;
  district: string | null;
  districtCode: string | null;
  courtName: string | null;
  courtNo: string | null;
  caseType: string | null;
  caseTypeLabel: string | null;
  caseStatus: string | null;
  caseStatusLabel: string | null;
  stage: string | null;
  category: string | null;
  filingNumber: string | null;
  filingDate: string | null;
  registrationNumber: string | null;
  registrationDate: string | null;
  firstHearingDate: string | null;
  nextHearingDate: string | null;
  lastHearingDate: string | null;
  decisionDate: string | null;
  disposalType: string | null;
  judges: string[];
  petitioners: string[];
  respondents: string[];
  petitionerAdvocates: string[];
  respondentAdvocates: string[];
  actsAndSections: string | null;
  provisions: {
    act: string | null;
    actKey: string | null;
    unit: string | null;
    number: string | null;
  }[];
  firDetails: {
    caseNumber: string | null;
    policeStation: string | null;
    year: string | null;
  } | null;
  hearings: CourtHearing[];
  orders: CourtOrderRef[];
  providerUpdatedAt: string | null;
}

/** "Petitioner vs Respondent" (search results and new cases have no title of their own). */
export function caseTitle(petitioners: string[], respondents: string[]): string {
  const side = (names: string[]) =>
    names.length === 0
      ? null
      : names.length === 1
        ? names[0]!
        : `${names[0]} + ${names.length - 1} others`;
  const p = side(petitioners);
  const r = side(respondents);
  return (p && r ? `${p} vs ${r}` : (p ?? r ?? 'Court case')).slice(0, 200);
}

const FILENAME = /^[A-Za-z0-9._-]{1,80}$/;

export function normaliseCaseDetail(cnr: string, data: unknown): CourtData {
  const d = (data ?? {}) as Record<string, unknown>;
  const c = (d.courtCaseData ?? {}) as Record<string, unknown>;
  const entity = (d.entityInfo ?? {}) as Record<string, unknown>;
  const lookup = ((d.descriptions as Record<string, unknown> | undefined)?.enumLookup ??
    {}) as Record<string, Record<string, string> | undefined>;
  const caseType = str(c.caseType, 40);
  const caseStatus = str(c.caseStatus, 40);
  const petitioners = strings(c.petitioners);
  const respondents = strings(c.respondents);
  const fir =
    c.firDetails && typeof c.firDetails === 'object'
      ? (c.firDetails as Record<string, unknown>)
      : null;
  const orders: CourtOrderRef[] = [];
  for (const [kind, list] of [
    ['judgment', c.judgmentOrders],
    ['interim', c.interimOrders],
  ] as const) {
    for (const o of objects(list)) {
      const filename = str(o.orderUrl, 80);
      if (!filename || !FILENAME.test(filename)) continue;
      orders.push({
        kind,
        date: date(o.orderDate),
        title: str(o.orderType ?? o.description, 200),
        filename,
      });
    }
  }
  orders.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
  const provisions = objects(c.provisions, 100).map((p) => ({
    act: str(p.act, 300),
    actKey: str(p.actKey, 40),
    unit: str(p.unit, 10),
    number: str(p.number, 40),
  }));
  const modified = typeof entity.dateModified === 'string' ? entity.dateModified : null;
  return {
    cnr,
    title: caseTitle(petitioners, respondents),
    establishmentCode: cnr.slice(0, 6),
    courtComplexCode: str(c.courtComplexCode, 20),
    state: str(c.state, 10),
    stateCode: str(c.stateCode, 10),
    district: str(c.district, 120),
    districtCode: str(c.districtCode, 20),
    courtName: str(c.courtName, 300),
    courtNo: str(c.courtNo, 20),
    caseType,
    caseTypeLabel: str(c.caseTypeRaw ?? (caseType ? lookup.caseType?.[caseType] : null), 200),
    caseStatus,
    caseStatusLabel: str(caseStatus ? lookup.caseStatus?.[caseStatus] : null, 100),
    stage: str(c.purpose, 200),
    category: str(c.caseCategoryFacetPath, 300),
    filingNumber: str(c.filingNumber, 60),
    filingDate: date(c.filingDate),
    registrationNumber: str(c.registrationNumber, 60),
    registrationDate: date(c.registrationDate),
    firstHearingDate: date(c.firstHearingDate),
    nextHearingDate: date(c.nextHearingDate),
    lastHearingDate: date(c.lastHearingDate),
    decisionDate: date(c.decisionDate),
    disposalType: str(c.disposalTypeRaw ?? c.disposalType, 100),
    judges: strings(c.judges, 10),
    petitioners,
    respondents,
    petitionerAdvocates: strings(c.petitionerAdvocates),
    respondentAdvocates: strings(c.respondentAdvocates),
    actsAndSections: str(c.actsAndSections, 1000),
    provisions,
    firDetails: fir
      ? {
          caseNumber: str(fir.caseNumber, 40),
          policeStation: str(fir.policeStation, 200),
          year: str(fir.year, 10),
        }
      : null,
    hearings: objects(c.historyOfCaseHearings).map((h) => ({
      date: date(h.businessOnDate),
      nextDate: date(h.hearingDate),
      purpose: str(h.purposeOfListing, 200),
      judge: str(h.judge, 200),
    })),
    orders,
    providerUpdatedAt: modified && !Number.isNaN(Date.parse(modified)) ? modified : null,
  };
}

/** Hash of what we show: equal hash = nothing changed for the advocate. */
export function dataHash(d: CourtData): string {
  const { providerUpdatedAt: _ignored, ...rest } = d;
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}

export const isDisposed = (d: CourtData) => d.caseStatus === 'DISPOSED';

/** Module 6 case_type from the court category (anything unclear → other). */
export function caseTypeFrom(d: CourtData): 'civil' | 'criminal' | 'family' | 'other' {
  const cat = `${d.category ?? ''} ${d.caseTypeLabel ?? ''}`.toLowerCase();
  if (d.firDetails || /criminal|crl|bail|ndps|ipc|bns/.test(cat)) return 'criminal';
  if (/family|matrimon|divorce|maintenance/.test(cat)) return 'family';
  if (/civil|suit|appeal|arbitration|execution/.test(cat)) return 'civil';
  return 'other';
}
