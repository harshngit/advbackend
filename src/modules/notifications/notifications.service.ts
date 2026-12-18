import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError, type FieldError } from '../../lib/errors.js';
import type { UserRole } from '../../lib/jwt.js';
import { eventSpec, prefTypesFor, type EventSpec } from './notify.catalog.js';
import * as repo from './notifications.repo.js';
import type { ListQuery, PrefsBody, ReadBody } from './notifications.schemas.js';

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

/** GET /v1/notifications */
export async function list(userId: string, query: ListQuery) {
  const beforeId = query.cursor
    ? (decodeCursor(query.cursor, [isUuidValue])[0] as string)
    : undefined;
  const rows = await repo.listNotifications(db, userId, {
    beforeId,
    limit: query.limit,
    unread: query.unread,
  });
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => ({
      id: r.id,
      type: r.type,
      title: r.title,
      body: r.body,
      data: (r.data ?? {}) as Record<string, unknown>,
      deepLink: r.deep_link,
      priority: r.priority,
      readAt: iso(r.read_at),
      createdAt: iso(r.created_at)!,
    })),
    nextCursor: rows.length > query.limit && last ? encodeCursor([last.id]) : null,
  };
}

/** GET /v1/notifications/unread-count (same number as GET /v1/me counts.notifications). */
export async function unreadCount(userId: string) {
  return { count: await repo.countUnread(db, userId) };
}

/** POST /v1/notifications/read */
export async function markRead(userId: string, body: ReadBody) {
  const updated = await repo.markRead(
    db,
    userId,
    body.all ? { all: true } : { ids: body.ids ?? [] },
  );
  return { updated };
}

/** GET /v1/notifications/prefs: one row per type the caller's role can receive by push. */
export async function getPrefs(userId: string, role: UserRole) {
  const [prefs, settings] = await Promise.all([
    repo.getPrefs(db, userId),
    repo.getSettings(db, userId),
  ]);
  const saved = new Map(prefs.map((p) => [p.type, p.push]));
  return {
    showDetailsOnLockScreen: settings?.show_details_on_lock_screen ?? false,
    items: prefTypesFor(role).map((type) => {
      const spec = eventSpec(type) as EventSpec;
      return {
        type,
        label: spec.label,
        group: spec.group,
        push: spec.prefsEditable ? (saved.get(type) ?? spec.defaultPush ?? true) : true,
        editable: spec.prefsEditable,
      };
    }),
  };
}

/** PUT /v1/notifications/prefs: only types the role can receive and the user may change. */
export async function putPrefs(userId: string, role: UserRole, body: PrefsBody) {
  const allowed = new Set(prefTypesFor(role));
  const errors: FieldError[] = [];
  const seen = new Set<string>();
  (body.items ?? []).forEach((item, i) => {
    const spec = eventSpec(item.type);
    let message: string | null = null;
    if (!spec || !allowed.has(item.type as never)) message = 'Unknown notification type.';
    else if (!spec.prefsEditable) message = 'This notification type cannot be turned off.';
    else if (seen.has(item.type)) message = 'This type is listed twice.';
    seen.add(item.type);
    if (message)
      errors.push({ location: 'body', path: `items.${i}.type`, message, code: 'custom' });
  });
  if (errors.length > 0) throw AppError.validation(errors);

  await db.transaction().execute(async (trx) => {
    if (body.items) await repo.upsertPrefs(trx, userId, body.items);
    if (body.showDetailsOnLockScreen !== undefined) {
      await repo.upsertSettings(trx, userId, body.showDetailsOnLockScreen);
    }
  });
  return getPrefs(userId, role);
}
