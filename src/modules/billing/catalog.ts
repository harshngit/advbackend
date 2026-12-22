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

/**
 * Zod schema for one audience: only that audience's keys (unknown → 400), each optional; a missing
 * key is stored as null (unlimited), and creditsIncluded as 0.
 */
export function entitlementsSchema(audience: Audience) {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const f of featuresFor(audience)) {
    shape[f] = f === 'creditsIncluded' ? creditsValue.optional() : limitValue.optional();
  }
  return z.object(shape).strict();
}

/** Every key of the audience, filled: null = unlimited, creditsIncluded = 0. */
export function normaliseEntitlements(audience: Audience, input: Entitlements): Entitlements {
  const out: Entitlements = {};
  for (const f of featuresFor(audience)) {
    const v = input[f];
    out[f] = f === 'creditsIncluded' ? 0 : v === undefined ? null : v;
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
              (f === 'creditsIncluded' ? 'Must be 0.' : 'null = unlimited.'),
          ),
      ]),
    ),
  )
  .strict();
