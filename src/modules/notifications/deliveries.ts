import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { logger } from '../../lib/logger.js';
import { pushProvider } from '../../lib/providers/index.js';
import type { PushPriority } from '../../lib/providers/types.js';

/**
 * Push deliveries (plans/09-notifications.md §2, §3). One `notification_deliveries` row per device
 * (session with a push token). `notify()` sends new rows at once; the runner's delivery tick sends
 * rows that are due again after a temporary failure.
 *
 * Claiming: a row is taken with FOR UPDATE SKIP LOCKED and its `next_attempt_at` pushed 2 minutes
 * ahead (a lease), so two ticks / processes never send the same row twice.
 * Status: queued → sent | skipped (no token) | failed. `failed` with a `next_attempt_at` is waiting
 * for a retry (30 s, then 2 min); after 3 attempts, or for a dead token, it is final.
 */
export const MAX_DELIVERY_ATTEMPTS = 3;
const RETRY_DELAYS_SEC = [30, 120];
const LEASE_SEC = 120;

interface Claimed {
  id: string;
  notification_id: string;
  session_id: string | null;
  title: string;
  body: string | null;
  attempts: number;
}

async function claim(options: { ids?: string[]; limit: number }): Promise<Claimed[]> {
  if (options.ids && options.ids.length === 0) return [];
  const idFilter = options.ids ? sql`AND id = ANY(${sql.val(options.ids)}::uuid[])` : sql``;
  const result = await sql<Claimed>`
    UPDATE notification_deliveries d
       SET next_attempt_at = now() + make_interval(secs => ${LEASE_SEC}),
           attempts = d.attempts + 1,
           updated_at = now()
     WHERE d.id IN (
       SELECT id FROM notification_deliveries
        WHERE status IN ('queued', 'failed')
          AND next_attempt_at IS NOT NULL
          AND next_attempt_at <= now()
          ${idFilter}
        ORDER BY next_attempt_at
        LIMIT ${options.limit}
        FOR UPDATE SKIP LOCKED)
    RETURNING d.id, d.notification_id, d.session_id, d.title, d.body, d.attempts`.execute(db);
  return result.rows;
}

async function finish(
  id: string,
  values: {
    status: 'sent' | 'failed' | 'skipped';
    error?: string | null;
    providerMessageId?: string | null;
    retryInSec?: number | null;
  },
) {
  await db
    .updateTable('notification_deliveries')
    .set({
      status: values.status,
      error: values.error ?? null,
      provider_message_id: values.providerMessageId ?? null,
      sent_at: values.status === 'sent' ? new Date() : null,
      next_attempt_at:
        values.retryInSec != null
          ? sql<Date>`now() + make_interval(secs => ${values.retryInSec})`
          : null,
      updated_at: new Date(),
    })
    .where('id', '=', id)
    .execute();
}

async function sendOne(row: Claimed): Promise<void> {
  const target = await db
    .selectFrom('notification_deliveries as d')
    .innerJoin('notifications as n', 'n.id', 'd.notification_id')
    .leftJoin('sessions as s', 's.id', 'd.session_id')
    .select([
      'n.type',
      'n.data',
      'n.deep_link',
      'n.priority',
      's.push_token',
      's.platform',
      's.revoked_at',
      's.expires_at',
    ])
    .where('d.id', '=', row.id)
    .executeTakeFirst();

  if (
    !target ||
    !target.push_token ||
    target.revoked_at !== null ||
    (target.expires_at && new Date(target.expires_at).getTime() <= Date.now())
  ) {
    await finish(row.id, { status: 'skipped', error: 'no active device token' });
    return;
  }

  const ids = (target.data ?? {}) as Record<string, unknown>;
  const data: Record<string, string> = {};
  for (const [k, v] of Object.entries(ids)) {
    if (v !== null && v !== undefined) data[k] = String(v);
  }
  data.notificationId = row.notification_id;
  data.type = target.type;
  if (target.deep_link) data.deepLink = target.deep_link;

  const provider = pushProvider();
  let result;
  try {
    result = await provider.send({
      token: target.push_token,
      platform: target.platform === 'ios' ? 'ios' : 'android',
      title: row.title,
      body: row.body,
      data,
      priority: (target.priority ?? 'normal') as PushPriority,
      collapseKey: target.type === 'chat.message' ? `chat:${data.threadId ?? ''}` : undefined,
    });
  } catch (err) {
    result = { ok: false as const, retry: true, error: (err as Error).message.slice(0, 300) };
  }

  if (result.ok) {
    await finish(row.id, { status: 'sent', providerMessageId: result.messageId });
    return;
  }
  if (result.deadToken) {
    // Token is dead everywhere: clear it from every session that holds it.
    await db
      .updateTable('sessions')
      .set({ push_token: null, updated_at: new Date() })
      .where('push_token', '=', target.push_token)
      .execute();
    await finish(row.id, { status: 'failed', error: `dead token: ${result.error}` });
    logger.info({ deliveryId: row.id }, 'push: dead token cleared');
    return;
  }
  const canRetry = result.retry && row.attempts < MAX_DELIVERY_ATTEMPTS;
  await finish(row.id, {
    status: 'failed',
    error: result.error,
    retryInSec: canRetry ? (RETRY_DELAYS_SEC[row.attempts - 1] ?? 600) : null,
  });
  logger.warn(
    { deliveryId: row.id, attempts: row.attempts, retry: canRetry },
    'push delivery failed',
  );
}

async function sendClaimed(rows: Claimed[]): Promise<number> {
  for (const row of rows) {
    try {
      await sendOne(row);
    } catch (err) {
      // The lease expires and the tick picks it up again.
      logger.error({ err, deliveryId: row.id }, 'push delivery crashed');
    }
  }
  return rows.length;
}

/** Sends these new delivery rows now (called by notify()). */
export async function sendDeliveriesNow(ids: string[]): Promise<void> {
  await sendClaimed(await claim({ ids, limit: ids.length }));
}

/** Runner tick: sends rows that are due (new ones notify() didn't finish, and retries). */
export async function runDeliveriesTick(limit = 100): Promise<{ processed: number }> {
  return { processed: await sendClaimed(await claim({ limit })) };
}

/**
 * Push the same notification again (SOS repeat alerts): new delivery rows for every signed-in device
 * with a token, same text as the first push, no new in-app row. Returns the number of rows sent.
 */
export async function repushNotification(notificationId: string, userId: string): Promise<number> {
  const first = await db
    .selectFrom('notification_deliveries')
    .select(['title', 'body'])
    .where('notification_id', '=', notificationId)
    .orderBy('created_at')
    .executeTakeFirst();
  const text =
    first ??
    (await db
      .selectFrom('notifications')
      .select(['title', 'body'])
      .where('id', '=', notificationId)
      .where('user_id', '=', userId)
      .executeTakeFirst());
  if (!text) return 0;
  const devices = await db
    .selectFrom('sessions')
    .select(['id', 'push_token'])
    .where('user_id', '=', userId)
    .where('revoked_at', 'is', null)
    .where('expires_at', '>', new Date())
    .where('push_token', 'is not', null)
    .execute();
  if (devices.length === 0) return 0;
  const provider = pushProvider().name;
  const rows = await db
    .insertInto('notification_deliveries')
    .values(
      devices.map((d) => ({
        notification_id: notificationId,
        user_id: userId,
        channel: 'push',
        session_id: d.id,
        target_masked: `…${(d.push_token ?? '').slice(-6)}`,
        provider,
        title: text.title,
        body: text.body,
        status: 'queued',
        next_attempt_at: new Date(),
      })),
    )
    .returning('id')
    .execute();
  await sendDeliveriesNow(rows.map((r) => r.id));
  return rows.length;
}
