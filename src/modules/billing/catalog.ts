import { z } from 'zod';

/**
 * ENTITLEMENT CATALOG (plans/22-monetisation-recording.md). The ONLY place a plan feature is
 * defined: a plan's `entitlements` may hold only these keys, and the backend checks each one at the
 * moment of the action (`assertEntitlement`, PLAN_LIMIT_REACHED). A new feature is added here, with
 * its counter in entitlements.ts and a test.
 *
 * Value: a whole number, or null = unlimited. Never add SOS (raise, respond, call, chat) or Call 112
 * here: safety features are never limited by a plan (catalog.test.ts checks this).
 *
 *   monthly  counted in the current calendar month (UTC); resetsAt = the 1st of next month
 *   total    counted now (active cases, storage); no reset
 *   fixed    not counted; the value itself is the grant (must stay 0 for now)
 */
export type Audience = 'client' | 'advocate';

export interface CatalogEntry {
  audiences: readonly Audience[];
  kind: 'monthly' | 'total' | 'fixed';
  unit: 'count' | 'mb' | 'credits';
  label: string;
  /** What a missing key means. Default null = unlimited; 0 = off (videoPostsPerMonth only). */
  missing?: 0;
}

export const ENTITLEMENT_CATALOG = {
  consultationRequestsPerMonth: {
    audiences: ['client'],
    kind: 'monthly',
    unit: 'count',
    label: 'Consultation requests a month',
  },
  openRequestsPerMonth: {
    audiences: ['client'],
    kind: 'monthly',
    unit: 'count',
    label: 'Open requests a month',
  },
  storageMb: {
    audiences: ['client', 'advocate'],
    kind: 'total',
    unit: 'mb',
    label: 'Storage (MB)',
  },
  activeCasesMax: { audiences: ['advocate'], kind: 'total', unit: 'count', label: 'Active cases' },
  jobPostsPerMonth: {
    audiences: ['advocate'],
    kind: 'monthly',
    unit: 'count',
    label: 'Job posts a month',
  },
  proxyRequestsPerMonth: {
    audiences: ['advocate'],
    kind: 'monthly',
    unit: 'count',
    label: 'Proxy requests a month',
  },
  // Module 18d: missing = 0 (off), unlike the other keys.
  videoPostsPerMonth: {
    audiences: ['advocate'],
    kind: 'monthly',
    unit: 'count',
    label: 'Video posts a month',
    missing: 0,
  },
  // Module 17 court data (plans/17-court-data.md). Monthly keys count only actions that cost us
  // money (a cached / stored answer is free). The AI summary and FIR PDF keys: missing = 0 (off).
  linkedCourtCasesMax: {
    audiences: ['advocate'],
    kind: 'total',
    unit: 'count',
    label: 'Cases linked to court data',
  },
  courtRefreshesPerMonth: {
    audiences: ['advocate'],
    kind: 'monthly',
    unit: 'count',
    label: 'Court data refreshes a month',
  },
  courtOrderDownloadsPerMonth: {
    audiences: ['advocate'],
    kind: 'monthly',
    unit: 'count',
    label: 'Court order downloads a month',
  },
  actSectionLookupsPerMonth: {
    audiences: ['advocate'],
    kind: 'monthly',
    unit: 'count',
    label: 'Act section lookups a month',
  },
  orderAiSummariesPerMonth: {
    audiences: ['advocate'],
    kind: 'monthly',
    unit: 'count',
    label: 'AI order summaries a month',
    missing: 0,
  },
  firPdfDownloadsPerMonth: {
    audiences: ['advocate'],
    kind: 'monthly',
    unit: 'count',
    label: 'FIR PDF downloads a month',
    missing: 0,
  },
  courtCaseSearchesPerMonth: {
    audiences: ['advocate'],
    kind: 'monthly',
    unit: 'count',
    label: 'Court case searches a month',
  },
  creditsIncluded: {
    audiences: ['advocate'],
    kind: 'fixed',
    unit: 'credits',
    label: 'Credits included',
  },
} as const satisfies Record<string, CatalogEntry>;

export type Feature = keyof typeof ENTITLEMENT_CATALOG;
export const FEATURES = Object.keys(ENTITLEMENT_CATALOG) as Feature[];
export type Entitlements = Partial<Record<Feature, number | null>>;

export const featuresFor = (audience: Audience): Feature[] =>
  FEATURES.filter((f) =>
    (ENTITLEMENT_CATALOG[f].audiences as readonly string[]).includes(audience),
  );

const MAX_VALUE = 1_000_000;
const limitValue = z.number().int().min(0).max(MAX_VALUE).nullable();
/** Credits are not sold until a lawyer confirms the Bar Council rules allow it. */
const creditsValue = z.literal(0, {
  errorMap: () => ({
    message: 'Included credits must stay 0 until a lawyer confirms credits can be part of a plan.',
  }),
});

/** The value of a key the plan does not set: 0 for `missing: 0` keys, else null (unlimited). */
export const missingValue = (f: Feature): number | null =>
  f === 'creditsIncluded' || (ENTITLEMENT_CATALOG[f] as CatalogEntry).missing === 0 ? 0 : null;

/** The plan's limit for `f`: explicit null = unlimited; missing → missingValue(f). */
export const limitOf = (ents: Entitlements, f: Feature): number | null => {
  const v = ents[f];
  return v === undefined ? missingValue(f) : v;
};

/**
 * Zod schema for one audience: only that audience's keys (unknown → 400), each optional; a missing
 * key is stored as null (unlimited), creditsIncluded as 0, and a `missing: 0` key as 0.
 */
export function entitlementsSchema(audience: Audience) {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const f of featuresFor(audience)) {
    shape[f] = f === 'creditsIncluded' ? creditsValue.optional() : limitValue.optional();
  }
  return z.object(shape).strict();
}

/** Every key of the audience, filled: null = unlimited, creditsIncluded = 0, missing: 0 keys = 0. */
export function normaliseEntitlements(audience: Audience, input: Entitlements): Entitlements {
  const out: Entitlements = {};
  for (const f of featuresFor(audience)) {
    const v = input[f];
    out[f] = f === 'creditsIncluded' ? 0 : v === undefined ? missingValue(f) : v;
  }
  return out;
}

/** OpenAPI: all catalog keys (each audience uses its own subset). */
export const entitlementsDoc = z
  .object(
    Object.fromEntries(
      FEATURES.map((f) => [
        f,
        (f === 'creditsIncluded' ? z.literal(0) : limitValue)
          .optional()
          .describe(
            `${ENTITLEMENT_CATALOG[f].label} (${ENTITLEMENT_CATALOG[f].audiences.join(', ')}). ` +
              (f === 'creditsIncluded'
                ? 'Must be 0.'
                : (ENTITLEMENT_CATALOG[f] as CatalogEntry).missing === 0
                  ? 'null = unlimited; 0 or missing = off.'
                  : 'null = unlimited.'),
          ),
      ]),
    ),
  )
  .strict();
