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
