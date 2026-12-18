import { sql } from 'kysely';
import { CREDITS } from '../../config/credits.js';
import { db } from '../../db/kysely.js';
import { hmacHex } from '../../lib/crypto.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { publish } from '../../realtime/publish.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import { notify } from '../notifications/notify.js';
import type { AdjustBody, LEDGER_KINDS, LedgerItem, LedgerQuery } from './credits.schemas.js';

/**
 * Credits wallet and ledger (plans/15d-open-requests.md, decided 17 Dec).
 *
 * `moveCredits` is the ONLY writer of both tables. The balance and its ledger row change in one
 * transaction; `op_key` is unique, so one movement can never happen twice; the balance can't go
 * below zero. The ledger is immutable (database trigger).
 */
type Kind = (typeof LEDGER_KINDS)[number];

export interface Movement {
  advocateId: string;
  delta: number;
  kind: Kind;
  opKey: string;
  ref?: { type: string; id: string };
  note?: string | null;
}

export const insufficientCredits = (needed: number, balance: number) =>
  AppError.conflict('CREDITS_INSUFFICIENT', 'You don’t have enough credits for this.', {
    needed,
    balance,
  });

async function ensureAccount(trx: Executor, advocateId: string): Promise<void> {
  await trx
    .insertInto('credit_accounts')
    .values({ advocate_id: advocateId })
    .onConflict((oc) => oc.column('advocate_id').doNothing())
    .execute();
}

/**
 * Moves credits inside the caller's transaction (locks the account row). Returns the new balance,
 * or null when this op_key already happened. Not enough credits → 409 CREDITS_INSUFFICIENT.
 */
export async function moveCredits(trx: Executor, m: Movement): Promise<number | null> {
  await ensureAccount(trx, m.advocateId);
  const account = await trx
    .selectFrom('credit_accounts')
    .select('balance')
    .where('advocate_id', '=', m.advocateId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  const done = await trx
    .selectFrom('credit_ledger')
    .select('id')
    .where('op_key', '=', m.opKey)
    .executeTakeFirst();
  if (done) return null;
  const balance = account.balance + m.delta;
  if (balance < 0) throw insufficientCredits(-m.delta, account.balance);
  const row = await trx
    .insertInto('credit_ledger')
    .values({
      advocate_id: m.advocateId,
      delta: m.delta,
      balance_after: balance,
      kind: m.kind,
      op_key: m.opKey,
      ref_type: m.ref?.type ?? null,
      ref_id: m.ref?.id ?? null,
      note: m.note ?? null,
    })
    // Only a movement of ANOTHER account can hold the same key here (an enrolment number used twice).
    .onConflict((oc) => oc.column('op_key').doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!row) return null;
  await trx
    .updateTable('credit_accounts')
    .set({ balance, updated_at: new Date() })
    .where('advocate_id', '=', m.advocateId)
    .execute();
  return balance;
}

// ---------------------------------------------------------------------------------------------
// Starting credits
// ---------------------------------------------------------------------------------------------

/** A keyed hash: the ledger never holds an enrolment number, and the same number is found again. */
const startingKey = (enrolmentNo: string) =>
  `starting:${hmacHex('credits-starting', enrolmentNo.toUpperCase().replace(/[^A-Z0-9/]/g, ''))}`;

/**
 * Starting credits, once per enrolment number. Call it in the transaction that verifies the
 * advocate. The same number again (a new account) gets an empty wallet. Returns true when given.
 */
export async function grantStartingCredits(
  trx: Executor,
  advocateId: string,
  enrolmentNo: string,
): Promise<boolean> {
  // Test accounts never get starting credits.
  const who = await trx
    .selectFrom('users')
    .select('is_test_account')
    .where('id', '=', advocateId)
    .executeTakeFirst();
  if (who?.is_test_account) return false;
  const balance = await moveCredits(trx, {
    advocateId,
    delta: CREDITS.starting,
    kind: 'starting',
    opKey: startingKey(enrolmentNo),
  });
  return balance !== null;
}

/**
 * One-time backfill (job `credits.starting`): advocates verified before this module have no wallet
 * yet. Each gets one through the same once-per-number rule, so running it again gives nothing.
 */
export async function backfillStartingCredits(): Promise<{ wallets: number; given: number }> {
  const rows = await db
    .selectFrom('advocate_profiles as p')
    .innerJoin('users as u', 'u.id', 'p.user_id')
    .leftJoin('credit_accounts as c', 'c.advocate_id', 'p.user_id')
    .select(['p.user_id', 'p.enrolment_no'])
    .where('p.status', '=', 'verified')
    .where('p.enrolment_no', 'is not', null)
    .where('u.deleted_at', 'is', null)
    .where('u.is_test_account', '=', false)
    .where('c.advocate_id', 'is', null)
    .limit(1000)
    .execute();
  let given = 0;
  for (const r of rows) {
    const ok = await db
      .transaction()
      .execute((trx) => grantStartingCredits(trx, r.user_id, r.enrolment_no!));
    if (ok) given += 1;
  }
  return { wallets: rows.length, given };
}

/** Job `credits.check`: every balance must equal the sum of its ledger. Reports, never repairs. */
export async function checkBalances(): Promise<{ wrong: number; sampleIds: string[] }> {
  const { rows } = await sql<{ advocate_id: string }>`
    select a.advocate_id
      from credit_accounts a
      left join (select advocate_id, sum(delta) as total from credit_ledger group by 1) l
        on l.advocate_id = a.advocate_id
     where a.balance <> coalesce(l.total, 0)
     limit 100`.execute(db);
  if (rows.length) logger.error({ wrong: rows.length }, 'credit balances differ from the ledger');
  return { wrong: rows.length, sampleIds: rows.slice(0, 20).map((r) => r.advocate_id) };
}

// ---------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------

export async function balanceOf(executor: Executor, advocateId: string): Promise<number> {
  const row = await executor
    .selectFrom('credit_accounts')
    .select('balance')
    .where('advocate_id', '=', advocateId)
    .executeTakeFirst();
  return row?.balance ?? 0;
}

/** GET /v1/credits */
export async function getWallet(advocateId: string) {
  return { balance: await balanceOf(db, advocateId), costPerAccept: CREDITS.costPerAccept };
}

const isTime = (v: string | null) => v !== null && !Number.isNaN(Date.parse(v));

async function ledgerPage(advocateId: string, q: LedgerQuery) {
  const c = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : undefined;
  const rows = await db
    .selectFrom('credit_ledger')
    .selectAll()
    .select(sql<string>`created_at::text`.as('created_text'))
    .where('advocate_id', '=', advocateId)
    .$if(c !== undefined, (qb) =>
      qb.where(sql<boolean>`(created_at, id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    rows: page,
    nextCursor: rows.length > q.limit && last ? encodeCursor([last.created_text, last.id]) : null,
  };
}

type LedgerRow = Awaited<ReturnType<typeof ledgerPage>>['rows'][number];
const toItem = (r: LedgerRow): LedgerItem => ({
  id: r.id,
  kind: r.kind as Kind,
  delta: r.delta,
  balanceAfter: r.balance_after,
  openRequestId: r.ref_type === 'open_request' ? r.ref_id : null,
  createdAt: new Date(r.created_at).toISOString(),
});

/** GET /v1/credits/ledger: newest first. */
export async function listLedger(advocateId: string, q: LedgerQuery) {
  const { rows, nextCursor } = await ledgerPage(advocateId, q);
  return { items: rows.map(toItem), nextCursor };
}

// ---------------------------------------------------------------------------------------------
// Super admin
// ---------------------------------------------------------------------------------------------

export interface AdminActor {
  adminId: string;
  ip: string | null;
}

async function assertAdvocate(id: string): Promise<void> {
  const row = await db
    .selectFrom('advocate_profiles as p')
    .innerJoin('users as u', 'u.id', 'p.user_id')
    .select('u.id')
    .where('u.id', '=', id)
    .where('u.role', '=', 'advocate')
    .executeTakeFirst();
  if (!row) throw AppError.notFound('Advocate not found.');
}

async function adminView(id: string, q: LedgerQuery) {
  const { rows, nextCursor } = await ledgerPage(id, q);
  return {
    advocateId: id,
    balance: await balanceOf(db, id),
    items: rows.map((r) => ({ ...toItem(r), note: r.note })),
    nextCursor,
  };
}

/** GET /v1/admin/advocates/:id/credits (super, audited). */
export async function viewForAdmin(id: string, q: LedgerQuery, actor: AdminActor) {
  await assertAdvocate(id);
  await insertAudit(db, {
    actorType: 'admin',
    actorId: actor.adminId,
    action: 'credits.view',
    targetType: 'user',
    targetId: id,
    ip: actor.ip,
    meta: {},
  });
  return adminView(id, q);
}

/** POST /v1/admin/advocates/:id/credits (super, audited): add or take away, never below zero. */
export async function adjust(id: string, body: AdjustBody, key: string, actor: AdminActor) {
  await assertAdvocate(id);
  await db.transaction().execute(async (trx) => {
    const balance = await moveCredits(trx, {
      advocateId: id,
      delta: body.delta,
      kind: 'admin_adjust',
      // The admin's Idempotency-Key: a repeat can't change the balance again, even after 24 h.
      opKey: `admin:${actor.adminId}:${key}`,
      ref: { type: 'admin_user', id: actor.adminId },
      note: body.reason,
    });
    if (balance === null) return;
    await insertAudit(trx, {
      actorType: 'admin',
      actorId: actor.adminId,
      action: 'credits.adjust',
      targetType: 'user',
      targetId: id,
      ip: actor.ip,
      meta: { delta: body.delta, balance, reason: body.reason },
    });
  });
  creditsChanged(id);
  if (body.delta > 0) {
    await notify('credits.added', { recipients: [id], dedupeKey: `credits.added:${key}` });
  }
  return adminView(id, { limit: 20 });
}

/** After commit: the app reloads the balance. */
export function creditsChanged(advocateId: string): void {
  publish(`user:${advocateId}`, 'me:changed', { fields: ['credits'] });
}
