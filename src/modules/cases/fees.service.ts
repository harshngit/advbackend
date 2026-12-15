import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isDateValue, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import type { Executor } from '../auth/auth.repo.js';
import { findOwnLiveCase } from './case-access.js';
import { caseNotFound, iso } from './cases.errors.js';
import * as repo from './cases.repo.js';
import type {
  CreateFeeBody,
  FeeEntryItem,
  FeeTotals,
  PageQuery,
  PatchFeeBody,
} from './cases.schemas.js';

/**
 * Fee entries (spec-v1 §8.1): `{ date, label, amountPaise, received }`. Totals:
 * feeTotalPaise = all entries, feeReceivedPaise = received ones, feeBalancePaise = the difference.
 * No separate "agreed fee" and no all-cases summary (decided 15 Dec, plans/06-cases.md Q4).
 */
const feeNotFound = () => AppError.notFound('Fee entry not found.');

function toFeeItem(row: repo.FeeRow): FeeEntryItem {
  return {
    id: row.id,
    date: row.date,
    label: row.label,
    amountPaise: Number(row.amount_paise),
    received: row.received,
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}

export async function totalsFor(executor: Executor, caseId: string): Promise<FeeTotals> {
  const t = await repo.feeTotals(executor, caseId);
  return {
    feeTotalPaise: t.total,
    feeReceivedPaise: t.received,
    feeBalancePaise: t.total - t.received,
  };
}

async function ownCaseOr404(advocateId: string, caseId: string) {
  if (!(await findOwnLiveCase(db, advocateId, caseId))) throw caseNotFound();
}

/** GET /v1/cases/:id/fees: latest first, with the case totals. */
export async function listFees(
  advocateId: string,
  caseId: string,
  query: PageQuery,
): Promise<{ items: FeeEntryItem[]; nextCursor: string | null; totals: FeeTotals }> {
  await ownCaseOr404(advocateId, caseId);
  let after: { date: string; id: string } | undefined;
  if (query.cursor) {
    const [date, id] = decodeCursor(query.cursor, [isDateValue, isUuidValue]);
    after = { date: date!, id: id! };
  }
  const [rows, totals] = await Promise.all([
    repo.listFees(db, { caseId, after, limit: query.limit }),
    totalsFor(db, caseId),
  ]);
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toFeeItem),
    nextCursor: rows.length > query.limit && last ? encodeCursor([last.date, last.id]) : null,
    totals,
  };
}

/** POST /v1/cases/:id/fees. */
export async function createFee(
  advocateId: string,
  caseId: string,
  input: CreateFeeBody,
): Promise<FeeEntryItem> {
  await ownCaseOr404(advocateId, caseId);
  const row = await repo.insertFee(db, {
    case_id: caseId,
    date: input.date,
    label: input.label,
    amount_paise: input.amountPaise,
    received: input.received ?? false,
  });
  return toFeeItem(row);
}

/** PATCH /v1/cases/:id/fees/:fid. */
export async function updateFee(
  advocateId: string,
  caseId: string,
  feeId: string,
  patch: PatchFeeBody,
): Promise<FeeEntryItem> {
  await ownCaseOr404(advocateId, caseId);
  if (!(await repo.findFee(db, caseId, feeId))) throw feeNotFound();
  const row = await repo.updateFee(db, feeId, {
    ...(patch.date !== undefined && { date: patch.date }),
    ...(patch.label !== undefined && { label: patch.label }),
    ...(patch.amountPaise !== undefined && { amount_paise: patch.amountPaise }),
    ...(patch.received !== undefined && { received: patch.received }),
  });
  return toFeeItem(row);
}

/** DELETE /v1/cases/:id/fees/:fid. Hard delete. */
export async function deleteFee(advocateId: string, caseId: string, feeId: string) {
  await ownCaseOr404(advocateId, caseId);
  if (!(await repo.findFee(db, caseId, feeId))) throw feeNotFound();
  await repo.deleteFee(db, feeId);
}
