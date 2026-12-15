import { sql, type Selectable } from 'kysely';
import type { LimitationCalcs, LimitationRules } from '../../db/types.js';
import { containsPattern } from '../../lib/search.js';
import type { Executor } from '../auth/auth.repo.js';

export type RuleRow = Selectable<LimitationRules>;
export type CalcRow = Selectable<LimitationCalcs>;

// --- Rules --------------------------------------------------------------------------------------

/** The app's list: approved + active rules, by code. */
export async function listUsableRules(db: Executor, q?: string): Promise<RuleRow[]> {
  let query = db
    .selectFrom('limitation_rules')
    .selectAll()
    .where('status', '=', 'approved')
    .where('is_active', '=', true);
  if (q) {
    const p = containsPattern(q);
    query = query.where((eb) =>
      eb.or([eb('code', 'ilike', p), eb('title', 'ilike', p), eb('statute_ref', 'ilike', p)]),
    );
  }
  return query.orderBy('code').execute();
}

/** A rule the calculator may use (approved + active), by code. */
export async function findUsableRule(db: Executor, code: string): Promise<RuleRow | undefined> {
  return db
    .selectFrom('limitation_rules')
    .selectAll()
    .where('code', '=', code)
    .where('status', '=', 'approved')
    .where('is_active', '=', true)
    .executeTakeFirst();
}

export async function findRule(db: Executor, id: string, forUpdate = false) {
  let q = db.selectFrom('limitation_rules').selectAll().where('id', '=', id);
  if (forUpdate) q = q.forUpdate();
  return q.executeTakeFirst();
}

export async function findRuleByCode(db: Executor, code: string) {
  return db.selectFrom('limitation_rules').selectAll().where('code', '=', code).executeTakeFirst();
}

export async function listAllRules(db: Executor) {
  return db.selectFrom('limitation_rules').selectAll().execute();
}

export async function listRulesAdmin(
  db: Executor,
  f: { status?: string; q?: string; afterCode?: string; limit: number },
) {
  let q = db.selectFrom('limitation_rules').selectAll();
  if (f.status) q = q.where('status', '=', f.status);
  if (f.q) {
    const p = containsPattern(f.q);
    q = q.where((eb) =>
      eb.or([eb('code', 'ilike', p), eb('title', 'ilike', p), eb('statute_ref', 'ilike', p)]),
    );
  }
  if (f.afterCode) q = q.where('code', '>', f.afterCode);
  return q
    .orderBy('code')
    .limit(f.limit + 1)
    .execute();
}

export type RuleValues = {
  code: string;
  title: string;
  statute_ref: string;
  days: number | null;
  months: number | null;
  start_event: string | null;
  copy_time_excludable: boolean;
  notes: string | null;
  source: string | null;
  is_active: boolean;
};

export async function insertRule(db: Executor, values: RuleValues): Promise<RuleRow> {
  return db
    .insertInto('limitation_rules')
    .values({ ...values, status: 'draft' })
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function updateRule(
  db: Executor,
  id: string,
  set: Partial<RuleValues> & {
    status?: string;
    approved_at?: Date | null;
    approved_by?: string | null;
  },
): Promise<RuleRow> {
  return db
    .updateTable('limitation_rules')
    .set({ ...set, updated_at: sql`now()` })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
}

// --- Holiday coverage -------------------------------------------------------------------------

/** Years with any holiday rows for this court or its state (national rows alone don't count). */
export async function holidayYears(
  db: Executor,
  court: { id: string; state: string },
): Promise<Set<number>> {
  const rows = await db
    .selectFrom('court_holidays')
    .select(sql<number>`distinct extract(year from date)::int`.as('y'))
    .where((eb) =>
      eb.or([
        eb('court_id', '=', court.id),
        eb.and([eb('court_id', 'is', null), sql<boolean>`lower(state) = lower(${court.state})`]),
      ]),
    )
    .execute();
  return new Set(rows.map((r) => Number(r.y)));
}

// --- Saved calculations -------------------------------------------------------------------------

const visible = (db: Executor, advocateId: string) =>
  db
    .selectFrom('limitation_calcs as l')
    .leftJoin('cases as c', 'c.id', 'l.case_id')
    .selectAll('l')
    .where('l.advocate_id', '=', advocateId)
    // A calculation linked to a deleted case is hidden with it (back on restore).
    .where((eb) => eb.or([eb('l.case_id', 'is', null), eb('c.deleted_at', 'is', null)]));

export async function findOwnCalc(
  db: Executor,
  advocateId: string,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<CalcRow | undefined> {
  let q = visible(db, advocateId).where('l.id', '=', id);
  if (options.forUpdate) q = q.forUpdate('l');
  return q.executeTakeFirst();
}

export async function listCalcs(
  db: Executor,
  f: { advocateId: string; caseId?: string; beforeId?: string; limit: number },
): Promise<CalcRow[]> {
  let q = visible(db, f.advocateId);
  if (f.caseId) q = q.where('l.case_id', '=', f.caseId);
  if (f.beforeId) q = q.where('l.id', '<', f.beforeId);
  return q
    .orderBy('l.id', 'desc')
    .limit(f.limit + 1)
    .execute();
}

export async function insertCalc(
  db: Executor,
  values: {
    advocate_id: string;
    case_id: string | null;
    rule_code: string | null;
    custom_days: number | null;
    custom_months: number | null;
    custom_label: string | null;
    court_id: string | null;
    order_date: string;
    copy_applied_on: string | null;
    copy_received_on: string | null;
    last_date: string;
    raw_last_date: string;
    latest_possible_date: string | null;
    breakdown: string;
    result: string;
    reviewed_ack: boolean;
    reminders_at: string[];
    title: string;
  },
): Promise<string> {
  const row = await db
    .insertInto('limitation_calcs')
    .values(values)
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

export async function updateCalc(
  db: Executor,
  id: string,
  set: Partial<{ case_id: string | null; title: string; diary_event_id: string | null }>,
): Promise<void> {
  await db
    .updateTable('limitation_calcs')
    .set({ ...set, updated_at: sql`now()` })
    .where('id', '=', id)
    .execute();
}

export async function deleteCalc(db: Executor, id: string): Promise<void> {
  await db.deleteFrom('limitation_calcs').where('id', '=', id).execute();
}
