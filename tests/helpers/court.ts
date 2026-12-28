import { db } from '../../src/db/kysely.js';
import { gateTiming } from '../../src/modules/court-data/provider/gate.js';
import {
  setCourtTransportForTests,
  type CourtTransport,
  type TransportRequest,
  type TransportResponse,
} from '../../src/modules/court-data/provider/transport.js';

/**
 * Module 17 tests: a mocked eCourtsIndia (NO network, never a paid call). Records every request.
 * `on()` handlers run newest first; the first that returns a response wins.
 */
export type Handler = (
  req: TransportRequest,
) => TransportResponse | undefined | Promise<TransportResponse | undefined>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const ok = (data: unknown, status = 200): TransportResponse => ({
  status,
  json: { data, meta: { request_id: `req-${Math.random().toString(36).slice(2, 10)}` } },
});
export const fail = (status: number, code = 'ERROR'): TransportResponse => ({
  status,
  json: { error: { code, message: code }, meta: { request_id: 'req-fail' } },
});

export function addDaysIso(days: number): string {
  const d = new Date(Date.now() + 5.5 * 3_600_000); // India date
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function caseDetail(cnr: string, o: Record<string, unknown> = {}) {
  return {
    courtCaseData: {
      cnr,
      cnrCourtCode: cnr.slice(0, 6),
      courtComplexCode: cnr.slice(0, 6),
      state: 'DL',
      stateCode: '26',
      district: 'New Delhi',
      districtCode: '7',
      courtName: 'Chief Metropolitan Magistrate New Delhi',
      courtNo: 2,
      caseType: 'CC',
      caseTypeRaw: 'Ct Cases',
      caseStatus: 'PENDING',
      filingNumber: '27843/2015',
      filingDate: '2015-12-21',
      registrationNumber: '24807/2016',
      registrationDate: '2015-12-21',
      nextHearingDate: addDaysIso(10),
      purpose: 'Misc. Arguments',
      judges: ['Chief Metropolitan Magistrate'],
      petitioners: ['ALPHA KUMAR'],
      respondents: ['BETA SINGH', 'GAMMA RAO'],
      petitionerAdvocates: ['ADV ONE'],
      respondentAdvocates: [],
      actsAndSections: 'Bharatiya Nyaya Sanhita (B.N.S.), 2023 | Section 115(2)',
      provisions: [{ act: 'BNS', actKey: '2023/45', unit: 's', number: '115(2)' }],
      firDetails: { caseNumber: '273', policeStation: 'Central', year: '2018' },
      historyOfCaseHearings: [
        {
          judge: 'CMM',
          businessOnDate: '2016-01-05',
          hearingDate: '2016-04-07',
          purposeOfListing: 'Appearance',
        },
      ],
      interimOrders: [
        { orderDate: '2017-10-27', description: 'COPY OF ORDER', orderUrl: 'order-1.pdf' },
      ],
      judgmentOrders: [],
      ...o,
    },
    entityInfo: { cnr, dateModified: new Date().toISOString() },
    files: { files: [] },
  };
}

export function mockCourt() {
  const calls: TransportRequest[] = [];
  const handlers: Handler[] = [];
  const details = new Map<string, Record<string, unknown>>();
  let delayMs = 0;
  const transport: CourtTransport = {
    name: 'test',
    async send(req) {
      calls.push(req);
      if (delayMs) await sleep(delayMs);
      for (const h of [...handlers].reverse()) {
        const r = await h(req);
        if (r) return r;
      }
      const p = req.path;
      const cnr = /\/case\/([A-Z]{4}[0-9]{12})/.exec(p)?.[1];
      if (cnr && /\/case\/[A-Z0-9]{16}$/.test(p))
        return ok(caseDetail(cnr, details.get(cnr) ?? {}));
      if (p.endsWith('/refresh')) return ok({ cnr, status: 'QUEUED' }, 202);
      const cnrs = ((req.body as { cnrs?: string[] } | undefined)?.cnrs ?? []).map(String);
      if (p.endsWith('/case/bulk-refresh')) return ok({ refreshed: [], queued: cnrs, invalid: [] });
      if (p.endsWith('/case/bulk-refresh-status')) {
        return ok({
          results: cnrs.map((c) => ({
            cnr: c,
            status: 'COMPLETED',
            completedAt: new Date(Date.now() + 1000).toISOString(),
            failureReason: null,
            refunded: false,
          })),
        });
      }
      return ok(null);
    },
  };
  setCourtTransportForTests(transport);
  gateTiming.backoffBaseMs = 1;
  gateTiming.pollMs = 20;
  return {
    calls,
    on: (h: Handler) => handlers.push(h),
    setDetail: (cnr: string, o: Record<string, unknown>) => details.set(cnr, o),
    setDelay: (ms: number) => {
      delayMs = ms;
    },
    count: (re: RegExp) => calls.filter((c) => re.test(`${c.method} ${c.path}`)).length,
    reset: () => {
      calls.length = 0;
      handlers.length = 0;
    },
  };
}

export const offCourt = () => setCourtTransportForTests(null);

/** A court our matcher can find for the default case detail (Delhi, CMM New Delhi). */
export async function insertDelhiCourt(name = 'Chief Metropolitan Magistrate New Delhi') {
  const r = await db
    .insertInto('courts')
    .values({
      name,
      kind: 'magistrate_court',
      district: 'New Delhi',
      state: 'Delhi',
      external_state_code: 'DL',
      external_district_code: '7',
      external_complex_code: `cx-${Math.random().toString(36).slice(2, 10)}`,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return r.id;
}

export async function setFreePlan(entitlements: Record<string, number | null>) {
  await db
    .insertInto('plans')
    .values({
      name: 'Free',
      price_paise: 0,
      billing_period: 'monthly',
      audience: 'advocate',
      entitlements: JSON.stringify(entitlements) as never,
      is_free: true,
    })
    .execute();
}

export async function setBudget(paise: number, jobSharePct?: number) {
  await db
    .insertInto('court_data_settings')
    .values({ id: 1, daily_budget_paise: paise, job_share_pct: jobSharePct ?? null })
    .onConflict((oc) =>
      oc
        .column('id')
        .doUpdateSet({ daily_budget_paise: paise, job_share_pct: jobSharePct ?? null }),
    )
    .execute();
}

export async function spendToday() {
  return db.selectFrom('court_data_spend_days').selectAll().executeTakeFirst();
}
