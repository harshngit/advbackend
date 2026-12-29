/**
 * eCourtsIndia prices per endpoint, in PAISE (docs/vendor/ecourtsindia-api-v4.md Part A, table A1).
 * The ONE place prices live. `payg` = Pay As You Go (3× base), `subscription` = Enterprise (1×).
 * COURT_DATA_PRICE_TIER picks the column. `perUnit` = the price is per CNR / per section.
 *
 * Rows marked `unconfirmed` (UNCONFIRMED) are "confirm on pricing page" in the spec: safe
 * placeholders — sections batch + equivalents ₹0.15 PAYG per section, acts search + resolve ₹0.60
 * PAYG per call (plans/17-court-data.md Q3).
 */
export type PriceTier = 'payg' | 'subscription';

export interface EndpointPrice {
  payg: number;
  subscription: number;
  perUnit?: boolean;
  unconfirmed?: boolean;
}

const FREE: EndpointPrice = { payg: 0, subscription: 0 };

export const COURT_DATA_PRICES = {
  'case.detail': { payg: 150, subscription: 50 },
  'case.refresh': { payg: 15, subscription: 5 },
  'case.bulkRefresh': { payg: 15, subscription: 5, perUnit: true },
  'case.bulkRefreshStatus': FREE,
  'search.v2': { payg: 60, subscription: 20 },
  'facets.search': FREE,
  'facets.full': FREE,
  enums: FREE,
  'structure.states': FREE,
  'structure.districts': FREE,
  'structure.complexes': FREE,
  'structure.courts': FREE,
  'causelist.availableDates': FREE,
  'causelist.cnrBatch': { payg: 30, subscription: 10, perUnit: true },
  'causelist.search': { payg: 300, subscription: 100 },
  // /order/ answers metadata only so far: kept, but not called until eCourtsIndia confirms the
  // download (ORDER_PDF_SOURCE=order). order-md gives the certified PDF as pdfBase64 (default).
  'order.pdf': { payg: 375, subscription: 125 },
  'order.md': { payg: 525, subscription: 175 },
  'case.provisions': { payg: 15, subscription: 5, perUnit: true },
  'acts.section': { payg: 15, subscription: 5 },
  // UNCONFIRMED (spec: "confirm on pricing page"): placeholders decided 28 Dec until the live test
  // compares our counter with the eCourtsIndia balance.
  'acts.sectionsBatch': { payg: 15, subscription: 5, perUnit: true, unconfirmed: true },
  'acts.equivalents': { payg: 15, subscription: 5, unconfirmed: true },
  'acts.resolve': { payg: 60, subscription: 20, unconfirmed: true },
  'acts.search': { payg: 60, subscription: 20, unconfirmed: true },
  'acts.status': FREE,
  // Later options (behind flags).
  'order.ai': { payg: 750, subscription: 250 },
  'fir.lookup': FREE,
  'fir.requestStatus': FREE,
  'fir.pdf': { payg: 500, subscription: 150 },
} as const satisfies Record<string, EndpointPrice>;

export type EndpointKey = keyof typeof COURT_DATA_PRICES;

/**
 * Where the certified order PDF comes from (ORDER_PDF_SOURCE in .env, a super admin can change it
 * in court_data_settings without a deploy). Default order-md (pdfBase64, signed=true).
 */
export const ORDER_PDF_SOURCES = ['order-md', 'order'] as const;
export type OrderPdfSource = (typeof ORDER_PDF_SOURCES)[number];
export const ORDER_PDF_SOURCE_DEFAULT: OrderPdfSource = 'order-md';
export const ORDER_PDF_ENDPOINT: Record<OrderPdfSource, EndpointKey> = {
  'order-md': 'order.md',
  order: 'order.pdf',
};

/** Price of one call in paise for `units` (CNRs / sections); free endpoints → 0. */
export function priceOf(endpoint: EndpointKey, tier: PriceTier, units = 1): number {
  const p: EndpointPrice = COURT_DATA_PRICES[endpoint];
  const one = p[tier];
  return p.perUnit ? one * Math.max(0, units) : one;
}

export const isPaidEndpoint = (endpoint: EndpointKey) =>
  (COURT_DATA_PRICES[endpoint] as EndpointPrice).payg > 0;
