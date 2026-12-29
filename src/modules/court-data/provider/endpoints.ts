import { courtFlags } from '../flags.js';
import type { EndpointKey } from '../../../config/court-data-prices.js';

/**
 * THE eCourtsIndia allowlist (docs/vendor/ecourtsindia-api-v4.md Part A, table A1): method + path.
 * Anything not here is refused before a request is made. Later options (order-ai, FIR) are listed
 * but only work when their flag is on. NEVER: /legal-check*, /electoral/*, v1 /search,
 * fir/catalog, fir/states (privacy / cost; tests check they can never match). order-md is allowed
 * only as the certified-PDF source (17-2, signed=true).
 */
const P = '/api/partner';
/** One path segment from our own data (CNR, codes, file names, act parts). */
const SEG = '[A-Za-z0-9._-]{1,80}';
const CNR = '[A-Z]{4}[0-9]{12}';
const ACT_KEY = '[a-z0-9]{1,10}(?:/[a-z0-9]{1,10}){1,3}';

export interface EndpointDef {
  method: 'GET' | 'POST';
  path: RegExp;
  /** Off unless this returns true (feature flags). */
  enabled?: () => boolean;
  /** Seconds before we give up (order-ai: the gateway closes at 125 s). */
  timeoutSec?: number;
}

const re = (s: string) => new RegExp(`^${P}${s}$`);

export const ENDPOINTS: Record<EndpointKey, EndpointDef> = {
  'case.detail': { method: 'GET', path: re(`/case/${CNR}`) },
  'case.refresh': { method: 'POST', path: re(`/case/${CNR}/refresh`) },
  'case.bulkRefresh': { method: 'POST', path: re('/case/bulk-refresh') },
  'case.bulkRefreshStatus': { method: 'POST', path: re('/case/bulk-refresh-status') },
  'search.v2': { method: 'GET', path: re('/v2/search') },
  'facets.search': { method: 'GET', path: re('/v2/facets/search') },
  'facets.full': { method: 'GET', path: re('/v2/facets/full') },
  enums: { method: 'GET', path: re('/enums') },
  'structure.states': { method: 'GET', path: re('/causelist/court-structure/states') },
  'structure.districts': {
    method: 'GET',
    path: re(`/causelist/court-structure/states/${SEG}/districts`),
  },
  'structure.complexes': {
    method: 'GET',
    path: re(`/causelist/court-structure/states/${SEG}/districts/${SEG}/complexes`),
  },
  'structure.courts': {
    method: 'GET',
    path: re(`/causelist/court-structure/states/${SEG}/districts/${SEG}/complexes/${SEG}/courts`),
  },
  'causelist.availableDates': { method: 'GET', path: re('/causelist/available-dates') },
  'causelist.cnrBatch': { method: 'POST', path: re('/causelist/cnr/batch') },
  'causelist.search': { method: 'GET', path: re('/causelist/search') },
  'order.pdf': { method: 'GET', path: re(`/case/${CNR}/order/${SEG}`) },
  // The conversion can take minutes: 524 / timeout are not charged, the app is asked to retry.
  'order.md': { method: 'GET', path: re(`/case/${CNR}/order-md/${SEG}`), timeoutSec: 130 },
  'case.provisions': { method: 'GET', path: re(`/case/${CNR}/provisions`) },
  'acts.section': { method: 'GET', path: re(`/acts/${ACT_KEY}/sections/${SEG}`) },
  'acts.sectionsBatch': { method: 'POST', path: re('/acts/sections/batch') },
  'acts.equivalents': { method: 'GET', path: re(`/acts/${ACT_KEY}/sections/${SEG}/equivalents`) },
  'acts.resolve': { method: 'GET', path: re('/acts/resolve') },
  'acts.search': { method: 'GET', path: re('/acts/search') },
  'acts.status': { method: 'GET', path: re('/acts/status') },
  'order.ai': {
    method: 'GET',
    path: re(`/case/${CNR}/order-ai/${SEG}`),
    enabled: () => courtFlags.orderAi(),
    timeoutSec: 130,
  },
  'fir.lookup': { method: 'GET', path: re('/fir/lookup'), enabled: () => courtFlags.firPdf() },
  'fir.requestStatus': {
    method: 'GET',
    path: re(`/fir/requests/${SEG}`),
    enabled: () => courtFlags.firPdf(),
  },
  'fir.pdf': {
    method: 'GET',
    path: new RegExp(`^${P}(?:/fir/pdf|/fir/firs/${SEG}/pdf)$`),
    enabled: () => courtFlags.firPdf(),
  },
};

/** Paths that must never be called, whatever the allowlist says (belt and braces). */
const NEVER: readonly RegExp[] = [
  /\/legal-check/i,
  /\/electoral(\/|$)/i,
  /^\/api\/partner\/search(\?|$)/,
  /\/fir\/catalog/i,
  /\/fir\/states/i,
];

export class CourtEndpointBlockedError extends Error {
  constructor(readonly endpoint: string) {
    super(`eCourtsIndia: ${endpoint} is not allowed; request refused before sending.`);
    this.name = 'CourtEndpointBlockedError';
  }
}

/** Throws unless (key, method, path) is on the allowlist and its flag is on. */
export function assertAllowed(key: EndpointKey, method: string, path: string): void {
  const def = ENDPOINTS[key];
  if (!def) throw new CourtEndpointBlockedError(key);
  if (NEVER.some((r) => r.test(path))) throw new CourtEndpointBlockedError(key);
  if (def.method !== method || !def.path.test(path)) throw new CourtEndpointBlockedError(key);
  if (def.enabled && !def.enabled()) throw new CourtEndpointBlockedError(key);
}

/** True when some allowlisted endpoint matches (method + path) — used by the never-list tests. */
export function matchesAnyEndpoint(method: string, path: string): boolean {
  if (NEVER.some((r) => r.test(path))) return false;
  return Object.values(ENDPOINTS).some((d) => d.method === method && d.path.test(path));
}

const seg = (v: string) => {
  if (!new RegExp(`^${SEG}$`).test(v)) throw new CourtEndpointBlockedError('segment');
  return encodeURIComponent(v);
};

/** Path builders: our values only, each segment checked. */
export const paths = {
  caseDetail: (cnr: string) => `${P}/case/${cnr}`,
  caseRefresh: (cnr: string) => `${P}/case/${cnr}/refresh`,
  bulkRefresh: () => `${P}/case/bulk-refresh`,
  bulkRefreshStatus: () => `${P}/case/bulk-refresh-status`,
  searchV2: () => `${P}/v2/search`,
  facetsSearch: () => `${P}/v2/facets/search`,
  enums: () => `${P}/enums`,
  states: () => `${P}/causelist/court-structure/states`,
  districts: (s: string) => `${P}/causelist/court-structure/states/${seg(s)}/districts`,
  complexes: (s: string, d: string) =>
    `${P}/causelist/court-structure/states/${seg(s)}/districts/${seg(d)}/complexes`,
  courts: (s: string, d: string, c: string) =>
    `${P}/causelist/court-structure/states/${seg(s)}/districts/${seg(d)}/complexes/${seg(c)}/courts`,
  availableDates: () => `${P}/causelist/available-dates`,
  cnrBatch: () => `${P}/causelist/cnr/batch`,
  orderPdf: (cnr: string, filename: string) => `${P}/case/${cnr}/order/${seg(filename)}`,
  orderMd: (cnr: string, filename: string) => `${P}/case/${cnr}/order-md/${seg(filename)}`,
  orderAi: (cnr: string, filename: string) => `${P}/case/${cnr}/order-ai/${seg(filename)}`,
  provisions: (cnr: string) => `${P}/case/${cnr}/provisions`,
  actSection: (actKey: string, number: string) => `${P}/acts/${actKey}/sections/${seg(number)}`,
  actEquivalents: (actKey: string, number: string) =>
    `${P}/acts/${actKey}/sections/${seg(number)}/equivalents`,
  actsResolve: () => `${P}/acts/resolve`,
  actsSearch: () => `${P}/acts/search`,
  actsStatus: () => `${P}/acts/status`,
  firLookup: () => `${P}/fir/lookup`,
  firPdf: () => `${P}/fir/pdf`,
  firPdfById: (firId: string) => `${P}/fir/firs/${seg(firId)}/pdf`,
  firRequest: (id: string) => `${P}/fir/requests/${seg(id)}`,
};
