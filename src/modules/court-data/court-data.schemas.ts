import { z } from 'zod';
import { exactObject } from '../../lib/exactObject.js';
import { courtCnr } from './snapshot.js';

/** Module 17-1 request / response schemas (Zod → validation + OpenAPI). */
export const lookupBody = exactObject({ cnr: courtCnr });
export type LookupBody = z.infer<typeof lookupBody>;

export const linkBody = exactObject({
  cnr: courtCnr,
  /** The court the advocate picked after 409 COURT_MATCH_NEEDED. */
  courtId: z.string().uuid().optional(),
  sharedWithClient: z.boolean().optional(),
});
export type LinkBody = z.infer<typeof linkBody>;

export const attachBody = exactObject({ cnr: courtCnr, courtId: z.string().uuid().optional() });
export type AttachBody = z.infer<typeof attachBody>;

export const caseIdParams = z.object({ id: z.string().uuid() }).strict();

// --- Responses (OpenAPI) -------------------------------------------------------------------------
const nul = z.string().nullable();
export const fromCourt = z.object({
  cnr: z.string(),
  title: z.string().describe('"Petitioner vs Respondent" built from the court data'),
  establishmentCode: z.string(),
  courtComplexCode: nul,
  state: nul,
  stateCode: nul,
  district: nul,
  districtCode: nul,
  courtName: nul,
  courtNo: nul,
  caseType: nul,
  caseTypeLabel: nul,
  caseStatus: nul,
  caseStatusLabel: nul,
  stage: nul,
  category: nul,
  filingNumber: nul,
  filingDate: nul,
  registrationNumber: nul,
  registrationDate: nul,
  firstHearingDate: nul,
  nextHearingDate: nul,
  lastHearingDate: nul,
  decisionDate: nul,
  disposalType: nul,
  judges: z.array(z.string()),
  petitioners: z.array(z.string()),
  respondents: z.array(z.string()),
  petitionerAdvocates: z.array(z.string()),
  respondentAdvocates: z.array(z.string()),
  actsAndSections: nul,
  provisions: z.array(z.object({ act: nul, actKey: nul, unit: nul, number: nul })),
  firDetails: z.object({ caseNumber: nul, policeStation: nul, year: nul }).nullable(),
  hearings: z.array(z.object({ date: nul, nextDate: nul, purpose: nul, judge: nul })),
  orders: z.array(
    z.object({
      kind: z.enum(['judgment', 'interim']),
      date: nul,
      title: nul,
      filename: z.string(),
    }),
  ),
  providerUpdatedAt: nul,
});

export const courtDataView = z.object({
  cnr: z.string(),
  source: z.literal('eCourts (via eCourtsIndia)'),
  lastSyncedAt: z.string().describe('When we last got this data from the court (UTC)'),
  nextSyncAt: nul,
  refreshStatus: z.enum(['none', 'pending', 'completed', 'failed']),
  nextRefreshAt: nul.describe('"Refresh now" is available again at this time (null = now)'),
  fromCourt,
});

const courtLite = z.object({
  id: z.string().uuid(),
  name: z.string(),
  district: nul,
  state: z.string(),
});
export const courtCandidate = courtLite.extend({ score: z.number() });

export const lookupResponse = courtDataView.extend({
  court: z.object({
    status: z.enum(['matched', 'needed']),
    court: courtLite.nullable(),
    candidates: z.array(courtCandidate),
  }),
  existingCaseId: z.string().uuid().nullable(),
  linked: z.boolean(),
});

export const linkResponse = courtDataView.extend({ caseId: z.string().uuid() });

export const refreshResponse = courtDataView.extend({
  refresh: z
    .enum(['queued', 'cooldown', 'pending', 'unavailable'])
    .describe(
      'queued = asked the court now (new data in ~1 minute); cooldown = refreshed recently ' +
        '(shared per case), see nextRefreshAt; pending = a refresh is already running; ' +
        'unavailable = court data is off',
    ),
});

// --- 17-2 court orders ---------------------------------------------------------------------------
export const orderIdParams = z.object({ id: z.string().uuid() }).strict();

export const courtOrderItem = z.object({
  id: z.string().uuid(),
  cnr: z.string(),
  kind: z.enum(['judgment', 'interim']),
  date: nul.describe('Order date (YYYY-MM-DD)'),
  title: nul,
  hasText: z.boolean().describe('Full order text is available (free) on GET /v1/court/orders/{id}'),
  pdf: z.object({
    stored: z
      .boolean()
      .describe('true = the certified copy is already with us: opening it costs nothing'),
    certified: z.literal(true),
    sizeBytes: z.number().nullable(),
    label: z.string(),
  }),
  source: z.literal('eCourts (via eCourtsIndia)'),
});
export const courtOrderList = z.object({
  items: z.array(courtOrderItem),
  nextCursor: z.null(),
});
export const courtOrderDetail = courtOrderItem.extend({
  caseId: z.string().uuid().nullable(),
  text: nul.describe('Full order text (markdown) from the court record; null when not published'),
  textSource: z.enum(['case_detail', 'order_md']).nullable(),
});
export const courtOrderPdf = z.object({
  url: z.string().describe('Signed link to the certified PDF; valid 5 minutes'),
  expiresAt: z.string(),
  servedFrom: z
    .enum(['provider', 'storage'])
    .describe('provider = fetched now (counted to courtOrderDownloadsPerMonth); storage = free'),
  certified: z.literal(true),
  sizeBytes: z.number(),
  label: z.string(),
});

// --- 17-3 my cases today -------------------------------------------------------------------------
export const listingItem = z.object({
  caseId: z.string().uuid(),
  caseTitle: z.string(),
  cnr: z.string(),
  date: z.string(),
  courtNo: nul.describe('Court room number'),
  listingNo: z.number().nullable().describe('Item number in the cause list'),
  judges: z.array(z.string()),
  courtName: nul,
  listType: nul.describe('e.g. CRIMINAL, CIVIL, DAILY'),
  listingFor: nul.describe('e.g. EVIDENCE, ARGUMENTS'),
  checkedAt: z.string(),
  source: z.literal('eCourts (via eCourtsIndia)'),
});
export const listingList = z.object({ items: z.array(listingItem), nextCursor: z.null() });

// --- 17-5 find my cases --------------------------------------------------------------------------
export const searchHit = z.object({
  cnr: z.string(),
  title: z.string().describe('"Petitioner vs Respondent"'),
  caseType: nul,
  caseTypeLabel: nul,
  caseStatus: nul,
  registrationNumber: nul,
  filingDate: nul,
  nextHearingDate: nul,
  decisionDate: nul,
  courtCode: nul,
  courtName: nul,
  judges: z.array(z.string()),
  petitioners: z.array(z.string()),
  respondents: z.array(z.string()),
  petitionerAdvocates: z.array(z.string()),
  respondentAdvocates: z.array(z.string()),
  existingCaseId: z
    .string()
    .uuid()
    .nullable()
    .describe('You already have a case with this CNR (show "Open" instead of "Add")'),
});
export const searchResponse = z.object({
  items: z.array(searchHit),
  nextCursor: z.string().nullable(),
  totalHits: z.number().nullable(),
  cached: z.boolean().describe('true = served from a search made in the last 24 h (no cost)'),
  fetchedAt: z.string(),
  source: z.literal('eCourts (via eCourtsIndia)'),
});
export const filterOption = z.object({
  field: z.enum(['courtCode', 'stateCode', 'districtCode']),
  value: z.string().describe('Send this as the filter value'),
  label: z.string(),
  key: nul,
  stateCode: nul,
});
export const filterList = z.object({ items: z.array(filterOption), nextCursor: z.null() });
