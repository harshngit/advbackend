import { LIMITATION_DIARY_TIME_IST } from '../../config/reminders.js';
import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { istDateOf, istDateTimeToUtc, todayIst } from '../../lib/istDate.js';
import type { Executor } from '../auth/auth.repo.js';
import { findOwnLiveCase } from '../cases/case-access.js';
import { bodyFieldError, caseNotFound, iso } from '../cases/cases.errors.js';
import { loadCourtCalendar } from '../courts/courts.calendar.js';
import { findActiveCourt } from '../courts/courts.repo.js';
import * as diaryRepo from '../diary/diary.repo.js';
import { cancelReminders } from '../reminders/reminders.service.js';
import { limitationReminderTimes, syncCalcReminders } from '../reminders/reminders.sync.js';
import {
  addDays,
  calculate,
  daysBetween,
  describePeriod,
  DISCLAIMER,
  S4_MAX_DAYS,
  type Period,
} from './limitation.engine.js';
import * as repo from './limitation.repo.js';
import type {
  CalcResult,
  CalculateBody,
  LimitationRule,
  ListCalcsQuery,
  PatchCalcBody,
  RulesQuery,
  SaveCalcBody,
  SavedCalc,
} from './limitation.schemas.js';

/**
 * Limitation calculator (spec-v1 §8.3, plans/08-limitation.md). The engine is pure
 * (limitation.engine.ts); this file resolves the rule / custom period and the court calendar,
 * saves calculations with a diary entry and reminders (15 / 7 / 2 days before).
 */

const calcNotFound = () => AppError.notFound('Calculation not found.');

export const ruleUnknown = () =>
  AppError.businessRule(
    'LIMITATION_RULE_UNKNOWN',
    'This rule is not available. Choose another rule or enter a custom period.',
    {
      fields: [
        {
          location: 'body',
          path: 'ruleCode',
          message: 'This rule is not available.',
          code: 'custom',
        },
      ],
    },
  );

export function rulePeriod(row: { days: number | null; months: number | null }): Period {
  return row.days !== null ? { days: row.days } : { months: row.months ?? 1 };
}

export function toRule(row: repo.RuleRow): LimitationRule {
  const period = rulePeriod(row);
  return {
    code: row.code,
    title: row.title,
    statuteRef: row.statute_ref,
    period: { days: row.days, months: row.months, text: describePeriod(period) },
    startEvent: row.start_event,
    copyTimeExcludable: row.copy_time_excludable,
    notes: row.notes,
  };
}

/** GET /v1/limitation/rules: approved + active only. */
export async function listRules(
  query: RulesQuery,
): Promise<{ items: LimitationRule[]; nextCursor: null }> {
  const rows = await repo.listUsableRules(db, query.q);
  return { items: rows.map(toRule), nextCursor: null };
}

// --- Calculate ----------------------------------------------------------------------------------

type Resolved = {
  result: CalcResult;
  rule: repo.RuleRow | null;
  customDays: number | null;
  customMonths: number | null;
  customLabel: string | null;
};

async function compute(executor: Executor, input: CalculateBody): Promise<Resolved> {
  let rule: repo.RuleRow | null = null;
  let period: Period;
  let copyTimeExcludable: boolean;
  let customPeriod: CalcResult['customPeriod'] = null;
  let customDays: number | null = null;
  let customMonths: number | null = null;
  let customLabel: string | null = null;

  if (input.ruleCode !== undefined) {
    rule = (await repo.findUsableRule(executor, input.ruleCode)) ?? null;
    if (!rule) throw ruleUnknown();
    period = rulePeriod(rule);
    copyTimeExcludable = rule.copy_time_excludable;
  } else {
    const c = input.custom!;
    customLabel = c.label ?? 'Custom period';
    copyTimeExcludable = c.copyTimeExcludable ?? false;
    if (c.days !== undefined) {
      period = { days: c.days };
      customDays = c.days;
    } else {
      const months = c.months ?? (c.years ?? 1) * 12;
      period = { months };
      customMonths = months;
    }
    customPeriod = {
      days: c.days ?? null,
      months: c.months ?? null,
      years: c.years ?? null,
      label: customLabel,
      copyTimeExcludable,
    };
  }

  let court: { id: string; name: string; state: string } | null = null;
  if (input.courtId) {
    const row = await findActiveCourt(executor, input.courtId);
    if (!row) throw bodyFieldError('courtId', 'Pick a court from the list.');
    court = { id: row.id, name: row.name, state: row.state };
  }

  const base = {
    period,
    startEvent: rule?.start_event ?? null,
    copyTimeExcludable,
    orderDate: input.orderDate,
    copyAppliedOn: input.copyAppliedOn ?? null,
    copyReceivedOn: input.copyReceivedOn ?? null,
    today: todayIst(),
    custom: rule === null,
  };
  let out = calculate({ ...base, calendar: null });
  if (court) {
    const raw = out.rawDeadline;
    const [calendar, years] = await Promise.all([
      loadCourtCalendar(court.id, raw, addDays(raw, S4_MAX_DAYS), executor),
      repo.holidayYears(executor, court),
    ]);
    out = calculate({ ...base, calendar, holidayYears: years });
  }

  const result: CalcResult = {
    rule: rule
      ? (({ code, title, statuteRef, startEvent, period: p }) => ({
          code,
          title,
          statuteRef,
          startEvent,
          period: p,
        }))(toRule(rule))
      : null,
    custom: rule === null,
    customPeriod,
    court: court ? { id: court.id, name: court.name } : null,
    orderDate: out.orderDate,
    copyAppliedOn: input.copyAppliedOn ?? null,
    copyReceivedOn: input.copyReceivedOn ?? null,
    periodEnd: out.periodEnd,
    copyDaysExcluded: out.copyDaysExcluded,
    rawDeadline: out.rawDeadline,
    adjustedDeadline: out.adjustedDeadline,
    latestPossibleDeadline: out.latestPossibleDeadline,
    certain: out.certain,
    daysRemaining: out.daysRemaining,
    breakdown: out.breakdown,
    assumptions: out.assumptions,
    warnings: out.warnings,
    disclaimer: out.disclaimer,
  };
  return { result, rule, customDays, customMonths, customLabel };
}

/** POST /v1/limitation/calculate: pure, saves nothing. */
export async function calculateOnly(input: CalculateBody): Promise<CalcResult> {
  return (await compute(db, input)).result;
}

// --- Saved calculations -------------------------------------------------------------------------

const PASSED = 'The last date has passed. Condonation of delay (s.5) is not calculated.';

function toSaved(row: repo.CalcRow): SavedCalc {
  const stored = row.result as unknown as CalcResult;
  const daysRemaining = daysBetween(todayIst(), stored.adjustedDeadline);
  const warnings = [...stored.warnings];
  if (daysRemaining < 0 && !warnings.includes(PASSED)) warnings.push(PASSED);
  return {
    ...stored,
    daysRemaining,
    warnings,
    id: row.id,
    title: row.title ?? stored.rule?.title ?? stored.customPeriod?.label ?? 'Calculation',
    caseId: row.case_id,
    reviewedAck: row.reviewed_ack,
    remindersAt: row.reminders_at,
    diaryEventId: row.diary_event_id,
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}

async function assertOwnLiveCase(executor: Executor, advocateId: string, caseId: string) {
  if (!(await findOwnLiveCase(executor, advocateId, caseId))) throw caseNotFound();
}

const diaryTitle = (title: string) => `Last date: ${title}`.slice(0, 200);

/**
 * POST /v1/limitation/calculations. Recomputed on the server (the app's numbers are never
 * trusted), saved with a snapshot, a diary entry at 10:00 IST on the last date (addToDiary,
 * default true) and reminders 15 / 7 / 2 days before it.
 */
export async function saveCalc(advocateId: string, input: SaveCalcBody): Promise<SavedCalc> {
  const id = await db.transaction().execute(async (trx) => {
    if (input.caseId) await assertOwnLiveCase(trx, advocateId, input.caseId);
    const r = await compute(trx, input);
    const { daysRemaining: _ignored, ...snapshot } = r.result;
    const title = input.title ?? r.rule?.title ?? r.customLabel ?? 'Calculation';
    const now = Date.now();
    const remindersAt = limitationReminderTimes(r.result.adjustedDeadline)
      .filter((t) => t.fireAt.getTime() > now)
      .map((t) => istDateOf(t.fireAt));
    const calcId = await repo.insertCalc(trx, {
      advocate_id: advocateId,
      case_id: input.caseId ?? null,
      rule_code: r.rule?.code ?? null,
      custom_days: r.customDays,
      custom_months: r.customMonths,
      custom_label: r.customLabel,
      court_id: r.result.court?.id ?? null,
      order_date: input.orderDate,
      copy_applied_on: input.copyAppliedOn ?? null,
      copy_received_on: input.copyReceivedOn ?? null,
      last_date: r.result.adjustedDeadline,
      raw_last_date: r.result.rawDeadline,
      latest_possible_date: r.result.latestPossibleDeadline,
      breakdown: JSON.stringify(r.result.breakdown),
      result: JSON.stringify(snapshot),
      reviewed_ack: true,
      reminders_at: remindersAt,
      title,
    });
    if (input.addToDiary ?? true) {
      const source = r.rule ? r.rule.statute_ref : 'custom period';
      const eventId = await diaryRepo.insertEvent(trx, {
        advocate_id: advocateId,
        kind: 'reminder',
        title: diaryTitle(title),
        starts_at: istDateTimeToUtc(r.result.adjustedDeadline, LIMITATION_DIARY_TIME_IST),
        duration_min: null,
        place: null,
        note: `Limitation: ${source}. ${DISCLAIMER}`,
        case_id: input.caseId ?? null,
        remind_before_min: [],
      });
      await repo.updateCalc(trx, calcId, { diary_event_id: eventId });
    }
    await syncCalcReminders(trx, calcId);
    return calcId;
  });
  return getCalc(advocateId, id);
}

/** GET /v1/limitation/calculations/:id. */
export async function getCalc(advocateId: string, id: string): Promise<SavedCalc> {
  const row = await repo.findOwnCalc(db, advocateId, id);
  if (!row) throw calcNotFound();
  return toSaved(row);
}

/** GET /v1/limitation/calculations: newest first. */
export async function listCalcs(
  advocateId: string,
  query: ListCalcsQuery,
): Promise<{ items: SavedCalc[]; nextCursor: string | null }> {
  let beforeId: string | undefined;
  if (query.cursor) beforeId = decodeCursor(query.cursor, [isUuidValue])[0] as string;
  const rows = await repo.listCalcs(db, {
    advocateId,
    caseId: query.caseId,
    beforeId,
    limit: query.limit,
  });
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toSaved),
    nextCursor: rows.length > query.limit && last ? encodeCursor([last.id]) : null,
  };
}

/** PATCH /v1/limitation/calculations/:id: link / unlink a case, rename (diary entry follows). */
export async function patchCalc(
  advocateId: string,
  id: string,
  patch: PatchCalcBody,
): Promise<SavedCalc> {
  await db.transaction().execute(async (trx) => {
    const row = await repo.findOwnCalc(trx, advocateId, id, { forUpdate: true });
    if (!row) throw calcNotFound();
    if (patch.caseId) await assertOwnLiveCase(trx, advocateId, patch.caseId);
    const title = patch.title ?? undefined;
    await repo.updateCalc(trx, id, {
      ...(patch.caseId !== undefined && { case_id: patch.caseId }),
      ...(title && { title }),
    });
    if (row.diary_event_id) {
      await diaryRepo.updateEvent(trx, row.diary_event_id, {
        ...(patch.caseId !== undefined && { case_id: patch.caseId }),
        ...(title && { title: diaryTitle(title) }),
      });
    }
    await syncCalcReminders(trx, id);
  });
  return getCalc(advocateId, id);
}

/** DELETE /v1/limitation/calculations/:id: removes it, its reminders and its diary entry. */
export async function deleteCalc(advocateId: string, id: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const row = await repo.findOwnCalc(trx, advocateId, id, { forUpdate: true });
    if (!row) throw calcNotFound();
    await cancelReminders(trx, 'limitation_calc', id);
    await repo.deleteCalc(trx, id);
    if (row.diary_event_id) {
      await cancelReminders(trx, 'diary_event', row.diary_event_id);
      await diaryRepo.deleteEvent(trx, row.diary_event_id);
    }
  });
}
