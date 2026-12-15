import { z } from 'zod';
import { exactObject } from '../../lib/exactObject.js';
import { optionalLine, plainTextField, requiredLine } from '../../lib/plainText.js';
import { isoDate } from '../courts/courts.schemas.js';

export const RULE_STATUSES = ['draft', 'approved'] as const;
export type RuleStatus = (typeof RULE_STATUSES)[number];

/** Sanity limits, not legal rules. */
export const MAX_DAYS = 36_500;
export const MAX_MONTHS = 1_200;
export const MAX_YEARS = 100;

const limit = z.coerce.number().int().min(1).max(100).default(20);
const cursor = z.string().max(400).optional();

/** A rule code: upper-case letters, digits, '.', '-', '_' (e.g. LA-ART-116A). */
export const ruleCode = z
  .string()
  .trim()
  .max(50)
  .transform((v) => v.toUpperCase())
  .pipe(z.string().regex(/^[A-Z0-9][A-Z0-9._-]{0,49}$/, 'Letters, digits, ".", "-" or "_".'));

const days = z.number().int().min(1).max(MAX_DAYS);
const months = z.number().int().min(1).max(MAX_MONTHS);
const years = z.number().int().min(1).max(MAX_YEARS);

/** A one-off period the advocate enters (no rule). Exactly one of days / months / years. */
export const customPeriod = exactObject({
  days: days.optional(),
  months: months.optional(),
  years: years.optional(),
  label: optionalLine(120, 'Label').optional(),
  copyTimeExcludable: z.boolean().optional(),
}).superRefine((v, ctx) => {
  const n = [v.days, v.months, v.years].filter((x) => x !== undefined).length;
  if (n !== 1) {
    ctx.addIssue({
      code: 'custom',
      path: ['days'],
      message: 'Give exactly one of days, months or years.',
    });
  }
});
export type CustomPeriodInput = z.infer<typeof customPeriod>;

const calcFields = {
  ruleCode: ruleCode.optional(),
  custom: customPeriod.optional(),
  orderDate: isoDate,
  copyAppliedOn: isoDate.nullable().optional(),
  copyReceivedOn: isoDate.nullable().optional(),
  courtId: z.string().uuid().nullable().optional(),
};

type CalcShape = {
  ruleCode?: string;
  custom?: unknown;
  orderDate: string;
  copyAppliedOn?: string | null;
  copyReceivedOn?: string | null;
};

function checkCalc(v: CalcShape, ctx: z.RefinementCtx) {
  if ((v.ruleCode === undefined) === (v.custom === undefined)) {
    ctx.addIssue({
      code: 'custom',
      path: ['ruleCode'],
      message: 'Choose a rule (ruleCode) or enter a custom period (custom), not both.',
    });
  }
  if (v.copyReceivedOn && !v.copyAppliedOn) {
    ctx.addIssue({
      code: 'custom',
      path: ['copyAppliedOn'],
      message: 'Enter the date you applied for the copy.',
    });
  }
  if (v.copyAppliedOn && v.copyAppliedOn < v.orderDate) {
    ctx.addIssue({
      code: 'custom',
      path: ['copyAppliedOn'],
      message: 'The copy can’t be applied for before the start date.',
    });
  }
  if (v.copyAppliedOn && v.copyReceivedOn && v.copyReceivedOn < v.copyAppliedOn) {
    ctx.addIssue({
      code: 'custom',
      path: ['copyReceivedOn'],
      message: 'The copy can’t be received before it was applied for.',
    });
  }
}

/** POST /v1/limitation/calculate (spec-v1 §8.3). */
export const calculateBody = exactObject(calcFields).superRefine(checkCalc);
export type CalculateBody = z.infer<typeof calculateBody>;

/** POST /v1/limitation/calculations: the same input + reviewedAck: true. */
export const saveCalcBody = exactObject({
  ...calcFields,
  reviewedAck: z.boolean().refine((v) => v === true, {
    message: 'Confirm that you have checked the result (reviewedAck: true).',
  }),
  title: optionalLine(200, 'Title').optional(),
  caseId: z.string().uuid().nullable().optional(),
  addToDiary: z.boolean().optional(),
}).superRefine(checkCalc);
export type SaveCalcBody = z.infer<typeof saveCalcBody>;

/** PATCH /v1/limitation/calculations/:id: link / unlink a case, rename. */
export const patchCalcBody = exactObject(
  {
    caseId: z.string().uuid().nullable().optional(),
    title: optionalLine(200, 'Title').optional(),
  },
  { atLeastOne: true },
);
export type PatchCalcBody = z.infer<typeof patchCalcBody>;

export const rulesQuery = z.object({ q: z.string().trim().max(100).optional() }).strict();
export type RulesQuery = z.infer<typeof rulesQuery>;

export const listCalcsQuery = z
  .object({ caseId: z.string().uuid().optional(), cursor, limit })
  .strict();
export type ListCalcsQuery = z.infer<typeof listCalcsQuery>;

export const calcParams = z.object({ id: z.string().uuid() }).strict();

// --- Admin: rule management ------------------------------------------------------------------
const ruleFields = {
  code: ruleCode,
  title: requiredLine(200, 'Title'),
  statuteRef: requiredLine(200, 'Statute reference'),
  days: days.nullable().optional(),
  months: months.nullable().optional(),
  years: years.nullable().optional(),
  startEvent: optionalLine(300, 'Start event').optional(),
  copyTimeExcludable: z.boolean().optional(),
  notes: plainTextField(1000, 'Notes').nullable().optional(),
  source: optionalLine(500, 'Source').optional(),
  isActive: z.boolean().optional(),
};

function onePeriod(
  v: { days?: number | null; months?: number | null; years?: number | null },
  ctx: z.RefinementCtx,
  required: boolean,
) {
  const n = [v.days, v.months, v.years].filter((x) => x !== undefined && x !== null).length;
  if (n > 1 || (required && n === 0)) {
    ctx.addIssue({
      code: 'custom',
      path: ['days'],
      message: 'Give exactly one of days, months or years.',
    });
  }
}

/** POST /v1/admin/limitation-rules: always created as draft. */
export const createRuleBody = exactObject(ruleFields).superRefine((v, ctx) =>
  onePeriod(v, ctx, true),
);
export type CreateRuleBody = z.infer<typeof createRuleBody>;

/** PATCH /v1/admin/limitation-rules/:id. A changed period / start / copy rule → back to draft. */
export const patchRuleBody = exactObject(
  {
    ...ruleFields,
    code: ruleCode.optional(),
    title: ruleFields.title.optional(),
    statuteRef: ruleFields.statuteRef.optional(),
  },
  { atLeastOne: true },
).superRefine((v, ctx) => onePeriod(v, ctx, false));
export type PatchRuleBody = z.infer<typeof patchRuleBody>;

export const adminRulesQuery = z
  .object({
    status: z.enum(RULE_STATUSES).optional(),
    q: z.string().trim().max(100).optional(),
    cursor,
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();
export type AdminRulesQuery = z.infer<typeof adminRulesQuery>;

export const ruleParams = z.object({ id: z.string().uuid() }).strict();

/** CSV columns of plans/data/limitation-rules-draft.csv (and the import). */
export const RULE_CSV_COLUMNS = [
  'code',
  'title',
  'statute_ref',
  'period_days',
  'period_months',
  'start_event',
  'copy_time_excludable',
  'notes',
  'source',
] as const;
export const RULE_IMPORT_MAX_ROWS = 1000;

// --- Responses ------------------------------------------------------------------------------
export const rulePeriod = z.object({
  days: z.number().int().nullable(),
  months: z.number().int().nullable(),
  text: z.string(),
});

export const limitationRule = z.object({
  code: z.string(),
  title: z.string(),
  statuteRef: z.string(),
  period: rulePeriod,
  startEvent: z.string().nullable(),
  copyTimeExcludable: z.boolean(),
  notes: z.string().nullable(),
});
export type LimitationRule = z.infer<typeof limitationRule>;

export const adminLimitationRule = limitationRule.extend({
  id: z.string().uuid(),
  status: z.enum(RULE_STATUSES),
  isActive: z.boolean(),
  source: z.string().nullable(),
  approvedAt: z.string().nullable(),
  approvedBy: z.string().uuid().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AdminLimitationRule = z.infer<typeof adminLimitationRule>;

export const breakdownLine = z.object({
  step: z.enum(['start', 'period', 's12_1', 's12_2', 's4', 'uncertain']),
  text: z.string(),
  date: z.string().nullable(),
  days: z.number().int().nullable(),
});

export const calcResult = z.object({
  rule: limitationRule
    .pick({ code: true, title: true, statuteRef: true, startEvent: true, period: true })
    .nullable(),
  custom: z.boolean(),
  customPeriod: z
    .object({
      days: z.number().int().nullable(),
      months: z.number().int().nullable(),
      years: z.number().int().nullable(),
      label: z.string(),
      copyTimeExcludable: z.boolean(),
    })
    .nullable(),
  court: z.object({ id: z.string().uuid(), name: z.string() }).nullable(),
  orderDate: z.string(),
  copyAppliedOn: z.string().nullable(),
  copyReceivedOn: z.string().nullable(),
  periodEnd: z.string(),
  copyDaysExcluded: z.number().int(),
  rawDeadline: z.string(),
  adjustedDeadline: z.string(),
  latestPossibleDeadline: z.string().nullable(),
  certain: z.boolean(),
  daysRemaining: z.number().int(),
  breakdown: z.array(breakdownLine),
  assumptions: z.array(z.string()),
  warnings: z.array(z.string()),
  disclaimer: z.string(),
});
export type CalcResult = z.infer<typeof calcResult>;

export const savedCalc = calcResult.extend({
  id: z.string().uuid(),
  title: z.string(),
  caseId: z.string().uuid().nullable(),
  reviewedAck: z.boolean(),
  remindersAt: z.array(z.string()),
  diaryEventId: z.string().uuid().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SavedCalc = z.infer<typeof savedCalc>;
