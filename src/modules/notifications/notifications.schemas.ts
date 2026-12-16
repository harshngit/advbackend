import { z } from 'zod';
import { exactObject } from '../../lib/exactObject.js';

/** GET /v1/notifications: newest first; `unread=true` = only unread. */
export const listQuery = z
  .object({
    cursor: z.string().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    unread: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
  })
  .strict();
export type ListQuery = z.infer<typeof listQuery>;

export const MAX_READ_IDS = 100;

/** POST /v1/notifications/read: `{ ids: [...] }` or `{ all: true }` (exactly one). */
export const readBody = exactObject({
  ids: z.array(z.string().uuid()).min(1).max(MAX_READ_IDS).optional(),
  all: z.literal(true).optional(),
}).superRefine((v, ctx) => {
  const value = v as { ids?: string[]; all?: true };
  if ((value.ids === undefined) === (value.all === undefined)) {
    ctx.addIssue({
      code: 'custom',
      path: ['ids'],
      message: 'Send either ids (up to 100) or all: true.',
    });
  }
});
export type ReadBody = { ids?: string[]; all?: true };

/** PUT /v1/notifications/prefs. Types are checked against the catalog in the service. */
export const prefsBody = exactObject(
  {
    showDetailsOnLockScreen: z.boolean().optional(),
    items: z
      .array(exactObject({ type: z.string().min(1).max(64), push: z.boolean() }))
      .min(1)
      .max(50)
      .optional(),
  },
  { atLeastOne: true },
);
export type PrefsBody = {
  showDetailsOnLockScreen?: boolean;
  items?: { type: string; push: boolean }[];
};

// --- Responses (OpenAPI) ----------------------------------------------------------------------

export const notificationItem = z.object({
  id: z.string().uuid(),
  type: z.string(),
  title: z.string(),
  body: z.string().nullable(),
  data: z.record(z.unknown()),
  deepLink: z.string().nullable(),
  priority: z.string().nullable(),
  readAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});

export const prefItem = z.object({
  type: z.string(),
  label: z.string(),
  group: z.string(),
  push: z.boolean(),
  editable: z.boolean(),
});

export const prefsResponse = z.object({
  showDetailsOnLockScreen: z.boolean(),
  items: z.array(prefItem),
});

export const readResponse = z.object({ updated: z.number().int() });
export const unreadCountResponse = z.object({ count: z.number().int() });
