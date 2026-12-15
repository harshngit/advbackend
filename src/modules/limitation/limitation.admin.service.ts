import { db } from '../../db/kysely.js';
import { CsvError, parseCsv, type CsvRecord } from '../../lib/csv.js';
import { AppError, type FieldError } from '../../lib/errors.js';
import { normalizePlainText, normalizeSingleLine } from '../../lib/plainText.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { ImportResult, ImportRowResult } from '../courts/courts.admin.schemas.js';
import type { AdminActor } from '../enrolment/enrolment.service.js';
import * as repo from './limitation.repo.js';
import {
  MAX_DAYS,
  MAX_MONTHS,
  RULE_CSV_COLUMNS,
  RULE_IMPORT_MAX_ROWS,
  type AdminLimitationRule,
  type AdminRulesQuery,
  type CreateRuleBody,
  type PatchRuleBody,
} from './limitation.schemas.js';
import { toRule } from './limitation.service.js';

/**
 * Limitation rule management (plans/08-limitation.md §1). Moderators and supers create, edit and
 * import rules; every new or imported rule is a draft. Only a super approves (decided 15 Dec).
 * Changing what a rule computes (period, start event, copy-time rule) sends it back to draft.
 * Every write is audit-logged.
 */

const PG_UNIQUE_VIOLATION = '23505';
const isUniqueViolation = (err: unknown) =>
  typeof err === 'object' &&
  err !== null &&
  (err as { code?: string }).code === PG_UNIQUE_VIOLATION;

const ruleExists = () =>
  AppError.conflict('LIMITATION_RULE_EXISTS', 'A rule with this code already exists.');
const ruleNotFound = () => AppError.notFound('Rule not found.');

export function toAdminRule(row: repo.RuleRow): AdminLimitationRule {
  return {
    ...toRule(row),
    id: row.id,
    status: row.status as 'draft' | 'approved',
    isActive: row.is_active,
    source: row.source,
    approvedAt: row.approved_at ? new Date(row.approved_at).toISOString() : null,
    approvedBy: row.approved_by,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

const audit = (
  executor: Parameters<typeof insertAudit>[0],
  actor: AdminActor,
  action: string,
  targetId: string | null,
  meta: Record<string, unknown> = {},
) =>
  insertAudit(executor, {
    actorType: 'admin',
    actorId: actor.adminId,
    action,
    targetType: 'limitation_rule',
    targetId,
    ip: actor.ip,
    meta,
  });

/** days / months / years → the stored (days XOR months). */
function periodValues(v: {
  days?: number | null;
  months?: number | null;
  years?: number | null;
}): { days: number | null; months: number | null } | undefined {
  if (v.days != null) return { days: v.days, months: null };
  if (v.months != null) return { days: null, months: v.months };
  if (v.years != null) return { days: null, months: v.years * 12 };
  return undefined;
}

/** Fields that change what the rule computes: an approved rule goes back to draft. */
const COMPUTING = ['days', 'months', 'start_event', 'copy_time_excludable'] as const;

// --- Read -------------------------------------------------------------------------------------

export async function listRules(
  query: AdminRulesQuery,
): Promise<{ items: AdminLimitationRule[]; nextCursor: string | null }> {
  let afterCode: string | undefined;
  if (query.cursor) {
    try {
      afterCode = Buffer.from(query.cursor, 'base64url').toString('utf8');
    } catch {
      afterCode = undefined;
    }
    if (!afterCode) {
      throw AppError.validation([
        { location: 'query', path: 'cursor', message: 'Invalid cursor.', code: 'custom' },
      ]);
    }
  }
  const rows = await repo.listRulesAdmin(db, { ...query, afterCode });
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toAdminRule),
    nextCursor:
      rows.length > query.limit && last
        ? Buffer.from(last.code, 'utf8').toString('base64url')
        : null,
  };
}

export async function getRule(id: string): Promise<AdminLimitationRule> {
  const row = await repo.findRule(db, id);
  if (!row) throw ruleNotFound();
  return toAdminRule(row);
}

// --- Write ------------------------------------------------------------------------------------

/** POST /v1/admin/limitation-rules: always a draft. */
export async function createRule(
  actor: AdminActor,
  input: CreateRuleBody,
): Promise<AdminLimitationRule> {
  const period = periodValues(input)!;
  try {
    const row = await db.transaction().execute(async (trx) => {
      const created = await repo.insertRule(trx, {
        code: input.code,
        title: input.title,
        statute_ref: input.statuteRef,
        ...period,
        start_event: input.startEvent ?? null,
        copy_time_excludable: input.copyTimeExcludable ?? false,
        notes: input.notes ?? null,
        source: input.source ?? null,
        is_active: input.isActive ?? true,
      });
      await audit(trx, actor, 'limitation_rule.create', created.id, { code: created.code });
      return created;
    });
    return toAdminRule(row);
  } catch (err) {
    if (isUniqueViolation(err)) throw ruleExists();
    throw err;
  }
}

/** PATCH /v1/admin/limitation-rules/:id. */
export async function updateRule(
  actor: AdminActor,
  id: string,
  patch: PatchRuleBody,
): Promise<AdminLimitationRule> {
  try {
    const row = await db.transaction().execute(async (trx) => {
      const current = await repo.findRule(trx, id, true);
      if (!current) throw ruleNotFound();
      const set: Partial<repo.RuleValues> = {
        ...(patch.code !== undefined && { code: patch.code }),
        ...(patch.title !== undefined && { title: patch.title }),
        ...(patch.statuteRef !== undefined && { statute_ref: patch.statuteRef }),
        ...periodValues(patch),
        ...(patch.startEvent !== undefined && { start_event: patch.startEvent }),
        ...(patch.copyTimeExcludable !== undefined && {
          copy_time_excludable: patch.copyTimeExcludable,
        }),
        ...(patch.notes !== undefined && { notes: patch.notes }),
        ...(patch.source !== undefined && { source: patch.source }),
        ...(patch.isActive !== undefined && { is_active: patch.isActive }),
      };
      const changed = (Object.keys(set) as (keyof repo.RuleValues)[]).filter(
        (k) => set[k] !== current[k],
      );
      const backToDraft =
        current.status === 'approved' &&
        changed.some((k) => (COMPUTING as readonly string[]).includes(k));
      const updated = await repo.updateRule(trx, id, {
        ...set,
        ...(backToDraft && { status: 'draft', approved_at: null, approved_by: null }),
      });
      await audit(trx, actor, 'limitation_rule.update', id, {
        changed,
        ...(backToDraft && { status: { before: 'approved', after: 'draft' } }),
      });
      return updated;
    });
    return toAdminRule(row);
  } catch (err) {
    if (isUniqueViolation(err)) throw ruleExists();
    throw err;
  }
}

/** POST /v1/admin/limitation-rules/:id/approve (super only). Approving twice is a no-op. */
export async function approveRule(actor: AdminActor, id: string): Promise<AdminLimitationRule> {
  const row = await db.transaction().execute(async (trx) => {
    const current = await repo.findRule(trx, id, true);
    if (!current) throw ruleNotFound();
    if (current.status === 'approved') return current;
    const updated = await repo.updateRule(trx, id, {
      status: 'approved',
      approved_at: new Date(),
      approved_by: actor.adminId,
    });
    await audit(trx, actor, 'limitation_rule.approve', id, { code: current.code });
    return updated;
  });
  return toAdminRule(row);
}

// --- CSV import -------------------------------------------------------------------------------

const bodyField = (path: string, message: string): FieldError => ({
  location: 'body',
  path,
  message,
  code: 'custom',
});

type Cell = string | null | undefined;
/** '' = not given; NULL = clear. */
function cell(values: Record<string, string>, column: string): Cell {
  const v = values[column]?.trim();
  if (v === undefined || v === '') return undefined;
  return v.toUpperCase() === 'NULL' ? null : v;
}

function intCell(v: Cell, max: number): number | null | undefined | 'bad' {
  if (v === undefined || v === null) return v;
  if (!/^\d+$/.test(v)) return 'bad';
  const n = Number(v);
  return n >= 1 && n <= max ? n : 'bad';
}

/**
 * POST /v1/admin/limitation-rules/import: same columns as plans/data/limitation-rules-draft.csv.
 * Matched on code. Preview unless apply. New rules are drafts; an update that changes what an
 * approved rule computes sends it back to draft.
 */
export async function importRules(
  csvText: string,
  apply: boolean,
  actor: AdminActor,
): Promise<ImportResult> {
  let records: CsvRecord[];
  try {
    records = parseCsv(csvText, {
      required: ['code', 'title', 'statute_ref'],
      allowed: [...RULE_CSV_COLUMNS],
      maxRows: RULE_IMPORT_MAX_ROWS,
    }).records;
  } catch (err) {
    if (err instanceof CsvError) throw AppError.validation([bodyField('body', err.message)]);
    throw err;
  }
  const existing = new Map((await repo.listAllRules(db)).map((r) => [r.code, r]));
  const seen = new Map<string, number>();
  const plans: { result: ImportRowResult; set: repo.RuleValues; match?: repo.RuleRow }[] = [];

  for (const record of records) {
    const v = record.values;
    const code = (cell(v, 'code') ?? '').toUpperCase();
    const result: ImportRowResult = {
      row: record.row,
      action: 'unchanged',
      key: code,
      changes: [],
      errors: [],
      warnings: [],
    };
    const err = (field: string, message: string) => result.errors.push({ field, message });
    if (!/^[A-Z0-9][A-Z0-9._-]{0,49}$/.test(code)) err('code', 'Letters, digits, ".", "-" or "_".');
    if (seen.has(code)) err('code', `Same code as row ${seen.get(code)}.`);
    else seen.set(code, record.row);

    const text = (col: string, max: number, required: boolean, multi = false) => {
      const raw = cell(v, col);
      if (raw === undefined || raw === null) {
        if (required) err(col, 'Required.');
        return null;
      }
      const clean = multi ? normalizePlainText(raw) : normalizeSingleLine(raw);
      if (Array.from(clean).length > max) err(col, `At most ${max} characters.`);
      return clean || null;
    };
    const title = text('title', 200, true);
    const statuteRef = text('statute_ref', 200, true);
    const startEvent = text('start_event', 300, false);
    const notes = text('notes', 1000, false, true);
    const source = text('source', 500, false);

    const d = intCell(cell(v, 'period_days'), MAX_DAYS);
    const m = intCell(cell(v, 'period_months'), MAX_MONTHS);
    if (d === 'bad') err('period_days', `A whole number from 1 to ${MAX_DAYS}.`);
    if (m === 'bad') err('period_months', `A whole number from 1 to ${MAX_MONTHS}.`);
    const hasD = typeof d === 'number';
    const hasM = typeof m === 'number';
    if (hasD === hasM) err('period_days', 'Give exactly one of period_days or period_months.');

    const copyRaw = cell(v, 'copy_time_excludable');
    let copy = false;
    if (copyRaw !== undefined && copyRaw !== null) {
      if (!/^(true|false)$/i.test(copyRaw)) err('copy_time_excludable', 'true or false.');
      else copy = copyRaw.toLowerCase() === 'true';
    }

    const set: repo.RuleValues = {
      code,
      title: title ?? '',
      statute_ref: statuteRef ?? '',
      days: hasD ? (d as number) : null,
      months: hasM ? (m as number) : null,
      start_event: startEvent,
      copy_time_excludable: copy,
      notes,
      source,
      is_active: true,
    };
    const match = existing.get(code);
    if (!match) {
      result.action = 'create';
      result.changes = ['new draft rule'];
    } else {
      const cols = [
        'title',
        'statute_ref',
        'days',
        'months',
        'start_event',
        'copy_time_excludable',
        'notes',
        'source',
      ] as const;
      result.changes = cols.filter((k) => set[k] !== match[k]);
      result.action = result.changes.length ? 'update' : 'unchanged';
      if (
        match.status === 'approved' &&
        result.changes.some((k) => (COMPUTING as readonly string[]).includes(k))
      ) {
        result.warnings.push('Approved rule: this change sends it back to draft.');
      }
    }
    if (result.errors.length) result.action = 'error';
    plans.push({ result, set, match });
  }

  const rows = plans.map((p) => p.result);
  const count = (a: ImportRowResult['action']) => rows.filter((r) => r.action === a).length;
  const summary = {
    rows: rows.length,
    create: count('create'),
    update: count('update'),
    unchanged: count('unchanged'),
    errors: count('error'),
  };
  if (!apply) return { applied: false, summary, rows };
  if (summary.errors > 0) {
    throw AppError.validation(
      rows.flatMap((r) => r.errors.map((e) => bodyField(`rows.${r.row}.${e.field}`, e.message))),
      'Fix the rows with errors, then apply again.',
    );
  }

  await db.transaction().execute(async (trx) => {
    const created: string[] = [];
    const updated: string[] = [];
    for (const p of plans) {
      if (!p.match) {
        created.push((await repo.insertRule(trx, p.set)).id);
      } else if (p.result.action === 'update') {
        const { code: _code, is_active: _active, ...set } = p.set;
        const backToDraft =
          p.match.status === 'approved' &&
          p.result.changes.some((k) => (COMPUTING as readonly string[]).includes(k));
        await repo.updateRule(trx, p.match.id, {
          ...set,
          ...(backToDraft && { status: 'draft', approved_at: null, approved_by: null }),
        });
        updated.push(p.match.id);
      }
    }
    await audit(trx, actor, 'limitation_rule.import', null, {
      created: created.length,
      updated: updated.length,
      createdIds: created,
      updatedIds: updated,
    });
  });
  return { applied: true, summary, rows };
}
