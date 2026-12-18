import { db } from '../../db/kysely.js';
import { logger } from '../../lib/logger.js';
import { pushProvider } from '../../lib/providers/index.js';
import { sendDeliveriesNow } from './deliveries.js';
import {
  DISABLED_CHANNELS,
  eventSpec,
  type EventSpec,
  type NotificationEvent,
  type NotifyContext,
  type NotifyData,
} from './notify.catalog.js';

/**
 * The one entry point for notifications (plans/09-notifications.md §3). For each recipient:
 *   1. in-app row in `notifications` (unique per user + dedupeKey: a repeat does nothing);
 *   2. channels: the catalog's, minus DISABLED_CHANNELS (SMS, email: not built), minus push when
 *      the user turned that type off (SOS / account messages can't be turned off);
 *   3. one push delivery row per signed-in device with a token, sent at once (retries by the runner);
 *   4. realtime `notification:new` to the user (Module 10).
 * Push-only events (`inApp: false` with a push channel, e.g. chat) write their row with
 * `in_list = false`: not in the bell list or its count, no `notification:new`; nothing is written
 * when there is no device to push to.
 *
 * `data` = ids (stored, sent as push data, used for the deep link). `context` = display text for
 * the titles (case title, court…), never sent as push data.
 */
export interface NotifyOptions {
  /** User ids. Events without app users (e.g. an SMS to a phone) pass none: logged only. */
  recipients?: string[];
  data?: NotifyData;
  context?: NotifyContext;
  /** Same key for the same user → one row, one push (e.g. `reminder:<id>`). */
  dedupeKey?: string;
}

export interface NotifyResult {
  userId: string;
  notificationId: string | null;
  /** false = an earlier call with the same dedupeKey already created it. */
  created: boolean;
  pushDeliveries: number;
}

/** Called after rows are written (the realtime gateway plugs in here). */
type CreatedListener = (n: {
  userId: string;
  notificationId: string;
  type: string;
  title: string;
  body: string | null;
  deepLink: string | null;
}) => void;
const createdListeners: CreatedListener[] = [];
export function onNotificationCreated(listener: CreatedListener): void {
  createdListeners.push(listener);
}

function cleanData(data: NotifyData = {}): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(data)) if (v !== undefined) out[k] = v;
  return out;
}

export function pushWanted(spec: EventSpec): boolean {
  return spec.channels.includes('push') && !DISABLED_CHANNELS.includes('push');
}

async function userWantsPush(userId: string, event: string, spec: EventSpec): Promise<boolean> {
  // SOS and account / verification messages ignore preferences.
  if (!spec.prefsEditable || spec.group === 'sos') return true;
  const pref = await db
    .selectFrom('notification_prefs')
    .select('push')
    .where('user_id', '=', userId)
    .where('type', '=', event)
    .executeTakeFirst();
  return pref?.push ?? spec.defaultPush ?? true;
}

async function showDetails(userId: string): Promise<boolean> {
  const row = await db
    .selectFrom('notification_settings')
    .select('show_details_on_lock_screen')
    .where('user_id', '=', userId)
    .executeTakeFirst();
  return row?.show_details_on_lock_screen ?? false;
}

const skipped = (userId: string): NotifyResult => ({
  userId,
  notificationId: null,
  created: false,
  pushDeliveries: 0,
});

async function notifyOne(
  event: NotificationEvent,
  spec: EventSpec,
  userId: string,
  options: NotifyOptions,
): Promise<NotifyResult> {
  const data = cleanData(options.data);
  const ctx = options.context ?? {};
  const deepLink = spec.deepLink(options.data ?? {});
  const text = spec.inAppText(options.data ?? {}, ctx);
  const wantPush = pushWanted(spec) && (await userWantsPush(userId, event, spec));
  const pushText = wantPush
    ? spec.pushText(options.data ?? {}, ctx, await showDetails(userId))
    : null;
  const provider = pushProvider().name;
  if (!spec.inApp && !pushText) return skipped(userId);

  const written = await db.transaction().execute(async (trx) => {
    const devices = pushText
      ? await trx
          .selectFrom('sessions')
          .select(['id', 'push_token'])
          .where('user_id', '=', userId)
          .where('revoked_at', 'is', null)
          .where('expires_at', '>', new Date())
          .where('push_token', 'is not', null)
          .execute()
      : [];
    if (!spec.inApp && devices.length === 0) return null;
    const row = await trx
      .insertInto('notifications')
      .values({
        user_id: userId,
        type: event,
        title: text.title,
        body: text.body,
        data: JSON.stringify(data),
        deep_link: deepLink,
        priority: spec.priority,
        dedupe_key: options.dedupeKey ?? null,
        in_list: spec.inApp,
      })
      .onConflict((oc) =>
        oc.columns(['user_id', 'dedupe_key']).where('dedupe_key', 'is not', null).doNothing(),
      )
      .returning('id')
      .executeTakeFirst();
    if (!row) return null;

    let deliveryIds: string[] = [];
    if (pushText && devices.length > 0) {
      const inserted = await trx
        .insertInto('notification_deliveries')
        .values(
          devices.map((d) => ({
            notification_id: row.id,
            user_id: userId,
            channel: 'push',
            session_id: d.id,
            target_masked: `…${(d.push_token ?? '').slice(-6)}`,
            provider,
            title: pushText.title,
            body: pushText.body,
            status: 'queued',
            next_attempt_at: new Date(),
          })),
        )
        .returning('id')
        .execute();
      deliveryIds = inserted.map((r) => r.id);
    }
    return { notificationId: row.id, deliveryIds };
  });

  if (!written) return skipped(userId);
  if (written.deliveryIds.length > 0) await sendDeliveriesNow(written.deliveryIds);
  for (const listener of spec.inApp ? createdListeners : []) {
    try {
      listener({
        userId,
        notificationId: written.notificationId,
        type: event,
        title: text.title,
        body: text.body,
        deepLink,
      });
    } catch (err) {
      logger.warn({ err }, 'notification listener failed');
    }
  }
  return {
    userId,
    notificationId: written.notificationId,
    created: true,
    pushDeliveries: written.deliveryIds.length,
  };
}

/** Same as notify() but throws on a database error (the reminder runner retries on it). */
export async function deliverEvent(
  event: NotificationEvent,
  options: NotifyOptions = {},
): Promise<NotifyResult[]> {
  const spec = eventSpec(event);
  if (!spec) throw new Error(`unknown notification event ${event}`);
  const recipients = [...new Set(options.recipients ?? [])];
  logger.info(
    { event, recipients: recipients.length, ids: cleanData(options.data) },
    'notification event',
  );
  if (recipients.length === 0 || (!spec.inApp && !pushWanted(spec))) return [];
  const results: NotifyResult[] = [];
  for (const userId of recipients) {
    results.push(await notifyOne(event, spec, userId, options));
  }
  return results;
}

/**
 * Fire-and-forget entry point for request handlers. Never throws (a notification must not break
 * the request that caused it): errors are logged with ids only. Await it only when you need the
 * result.
 */
export async function notify(
  event: NotificationEvent,
  options: NotifyOptions = {},
): Promise<NotifyResult[]> {
  try {
    return await deliverEvent(event, options);
  } catch (err) {
    logger.error({ err, event, ids: cleanData(options.data) }, 'notify failed');
    return [];
  }
}
