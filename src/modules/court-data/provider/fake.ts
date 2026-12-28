import type { TransportRequest, TransportResponse } from './transport.js';

/**
 * COURT_DATA_PROVIDER=log: made-up answers in the provider's shapes (Part B), so the app can be
 * built and tested without a paid call. Nothing here is real court data.
 */
const ok = (data: unknown): TransportResponse => ({
  status: 200,
  json: { data, meta: { request_id: `log-${Date.now()}` } },
});

const cnrOf = (path: string) => /\/case\/([A-Z]{4}[0-9]{12})/.exec(path)?.[1] ?? 'XXXX000000000000';

const addDays = (days: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

export function fakeCaseDetail(cnr: string) {
  return {
    courtCaseData: {
      cnr,
      cnrCourtCode: cnr.slice(0, 6),
      courtComplexCode: cnr.slice(0, 6),
      state: cnr.slice(0, 2),
      stateCode: '1',
      district: 'Sample District',
      districtCode: '1',
      courtName: 'Sample Court (made-up data)',
      courtNo: 1,
      caseType: 'CS',
      caseTypeRaw: 'Civil Suit',
      caseStatus: 'PENDING',
      filingNumber: `1/${cnr.slice(-4)}`,
      filingDate: `${cnr.slice(-4)}-01-10`,
      registrationNumber: `1/${cnr.slice(-4)}`,
      registrationDate: `${cnr.slice(-4)}-01-12`,
      firstHearingDate: `${cnr.slice(-4)}-02-01`,
      nextHearingDate: addDays(3),
      lastHearingDate: addDays(-20),
      purpose: 'Arguments',
      judges: ['Sample Judge'],
      petitioners: ['Sample Petitioner'],
      respondents: ['Sample Respondent'],
      petitionerAdvocates: ['Sample Advocate'],
      respondentAdvocates: [],
      actsAndSections: 'Code of Civil Procedure, 1908 | Section 9',
      provisions: [],
      historyOfCaseHearings: [
        {
          judge: 'Sample Judge',
          businessOnDate: addDays(-20),
          hearingDate: addDays(3),
          purposeOfListing: 'Arguments',
        },
      ],
      judgmentOrders: [],
      interimOrders: [
        { orderDate: addDays(-20), description: 'COPY OF ORDER', orderUrl: 'order-1.pdf' },
      ],
    },
    entityInfo: { cnr, dateModified: new Date().toISOString() },
    files: { files: [] },
  };
}

export function fakeResponse(req: TransportRequest): TransportResponse {
  const p = req.path;
  if (/\/case\/[A-Z0-9]{16}$/.test(p)) return ok(fakeCaseDetail(cnrOf(p)));
  if (p.endsWith('/refresh')) return { ...ok({ cnr: cnrOf(p), status: 'QUEUED' }), status: 202 };
  const cnrs = ((req.body as { cnrs?: string[] } | undefined)?.cnrs ?? []).map(String);
  if (p.endsWith('/case/bulk-refresh')) return ok({ refreshed: [], queued: cnrs, invalid: [] });
  if (p.endsWith('/case/bulk-refresh-status')) {
    return ok({
      results: cnrs.map((cnr) => ({
        cnr,
        status: 'COMPLETED',
        completedAt: new Date().toISOString(),
        failureReason: null,
        refunded: false,
      })),
    });
  }
  if (p.endsWith('/enums')) return ok({ enums: {} });
  if (p.endsWith('/causelist/cnr/batch')) {
    return ok(cnrs.map((cnr) => ({ cnr, hasCauselist: false, nextListing: null })));
  }
  return ok(null);
}
