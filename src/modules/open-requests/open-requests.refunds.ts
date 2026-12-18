import { sql, type RawBuilder } from 'kysely';
import { db } from '../../db/kysely.js';
import { logger } from '../../lib/logger.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import { creditsChanged, moveCredits } from '../credits/credits.service.js';
import { notify } from '../notifications/notify.js';
import { requestChanged } from './open-requests.client.js';
import * as repo from './open-requests.repo.js';

/**
 * Refunds (decided 17 Dec): full, automatic, once (op_key `refund:<request>:<advocate>`), with a
 * ledger row. Due when the client has not written to the advocate since the accept and:
 *   - 72 hours passed (job, every 5 minutes),
 *   - the client closed the request, blocked the advocate, or asked to delete their account.
 * A request removed as fake refunds everyone who accepted, written or not.
 * Lock order as for an accept: the request row, then the credit account.
 */
export const REFUND_AFTER_HOURS = 72;

export type RefundCause = 'no_reply' | 'closed' | 'blocked' | 'account_deleted' | 'removed';

/** The client wrote in the pair's chat after the accept (system lines have no sender). */
function clientWrote(client: string | RawBuilder<string>) {
  const c = typeof client === 'string' ? sql`${client}::uuid` : client;
  return sql<boolean>`exists (
    select 1 from chat_threads t join messages m on m.thread_id = t.id
     where t.pair_key = ${c}::text || ':' || s.advocate_id::text
       and m.sender_id = ${c} and m.created_at > s.accepted_at)`;
}

/** Refunds the due accepts of one LOCKED request; returns who got credits back. */
export async function refundTx(
  trx: Executor,
  r: { id: string; client_id: string },
  cause: RefundCause,
  only?: string,
): Promise<string[]> {
  const due = await trx
    .selectFrom('open_request_advocates as s')
    .select(['s.advocate_id', 's.credits_paid'])
    .where('s.request_id', '=', r.id)
    .where('s.state', '=', 'accepted')
    .where('s.refunded_at', 'is', null)
    .where('s.credits_paid', '>', 0)
    .$if(only !== undefined, (q) => q.where('s.advocate_id', '=', only!))
    .$if(cause !== 'removed', (q) => q.where(sql<boolean>`not ${clientWrote(r.client_id)}`))
    .$if(cause === 'no_reply', (q) =>
      q.where(
        's.accepted_at',
        '<=',
        sql<Date>`now() - make_interval(hours => ${REFUND_AFTER_HOURS})`,
      ),
    )
    .orderBy('s.advocate_id')
    .execute();
  const refunded: string[] = [];
  for (const d of due) {
    const balance = await moveCredits(trx, {
      advocateId: d.advocate_id,
      delta: d.credits_paid!,
      kind: 'refund',
      opKey: `refund:${r.id}:${d.advocate_id}`,
      ref: { type: 'open_request', id: r.id },
      note: cause,
    });
    await trx
      .updateTable('open_request_advocates')
      .set({ refunded_at: new Date(), updated_at: new Date() })
      .where('request_id', '=', r.id)
      .where('advocate_id', '=', d.advocate_id)
      .execute();
    if (balance === null) continue;
    await insertAudit(trx, {
      actorType: 'system',
      actorId: null,
      action: 'credits.refund',
      targetType: 'open_request',
      targetId: r.id,
      meta: { advocateId: d.advocate_id, credits: d.credits_paid, cause },
    });
    refunded.push(d.advocate_id);
  }
  return refunded;
}

/** After commit: tell each advocate, and their app reloads the balance. */
export async function announceRefunds(requestId: string, advocates: string[]): Promise<void> {
  for (const a of advocates) {
    creditsChanged(a);
    await notify('credits.refunded', {
      recipients: [a],
      data: { requestId },
      dedupeKey: `credits.refunded:${requestId}`,
    });
  }
}

/** Job: accepts the client did not answer within 72 hours. */
export async function runNoReplyRefunds(): Promise<{ refunded: number }> {
  const due = await db
    .selectFrom('open_request_advocates as s')
    .innerJoin('open_requests as r', 'r.id', 's.request_id')
    .select(['s.request_id', 's.advocate_id', 'r.client_id'])
    .where('s.state', '=', 'accepted')
    .where('s.refunded_at', 'is', null)
    .where('s.accepted_at', '<=', sql<Date>`now() - make_interval(hours => ${REFUND_AFTER_HOURS})`)
    .where(sql<boolean>`not ${clientWrote(sql<string>`r.client_id`)}`)
    .orderBy('s.accepted_at')
    .limit(500)
    .execute();
  let refunded = 0;
  for (const d of due) {
    try {
      const out = await db.transaction().execute(async (trx) => {
        const r = await repo.lockRequest(trx, d.request_id);
        return r ? refundTx(trx, r, 'no_reply', d.advocate_id) : [];
      });
      await announceRefunds(d.request_id, out);
      refunded += out.length;
    } catch (err) {
      logger.error({ err, requestId: d.request_id }, 'open request refund failed');
    }
  }
  return { refunded };
}

/** The client blocked an advocate: their accepts on the client's requests, before any reply. */
export async function refundOnBlock(clientId: string, advocateId: string): Promise<void> {
  const rows = await db
    .selectFrom('open_request_advocates as s')
    .innerJoin('open_requests as r', 'r.id', 's.request_id')
    .select('r.id')
    .where('r.client_id', '=', clientId)
    .where('s.advocate_id', '=', advocateId)
    .where('s.state', '=', 'accepted')
    .where('s.refunded_at', 'is', null)
    .orderBy('r.id')
    .execute();
  for (const { id } of rows) {
    const out = await db.transaction().execute(async (trx) => {
      const r = await repo.lockRequest(trx, id);
      return r ? refundTx(trx, r, 'blocked', advocateId) : [];
    });
    await announceRefunds(id, out);
  }
}

/** The client asked to delete their account: live requests close, unanswered accepts refunded. */
export async function closeForLeavingClient(clientId: string): Promise<void> {
  const rows = await db
    .selectFrom('open_requests')
    .select('id')
    .where('client_id', '=', clientId)
    .where((eb) =>
      eb.or([
        eb('status', 'in', ['open', 'full']),
        eb('ended_at', '>', sql<Date>`now() - interval '4 days'`),
      ]),
    )
    .orderBy('id')
    .execute();
  for (const { id } of rows) {
    const out = await db.transaction().execute(async (trx) => {
      const r = await repo.lockRequest(trx, id);
      if (!r) return { refunded: [] as string[], closed: false };
      const live = r.status === 'open' || r.status === 'full';
      if (live) {
        await trx
          .updateTable('open_requests')
          .set({
            status: 'closed',
            closed_reason: 'other',
            ended_at: new Date(),
            updated_at: new Date(),
          })
          .where('id', '=', id)
          .execute();
      }
      return { refunded: await refundTx(trx, r, 'account_deleted'), closed: live };
    });
    await announceRefunds(id, out.refunded);
    if (out.closed) await requestChanged(id, clientId, 'closed');
  }
}
