import { z } from 'zod';
import { exactObject } from '../../lib/exactObject.js';
import { optionalLine, plainTextField, requiredLine } from '../../lib/plainText.js';

/**
 * My notes (spec-v2 §6, plans/13-my-notes.md). The folder is `my-notes` so it is never confused
 * with case notes (`cases/notes.service.ts`).
 */

export const NOTE_TAGS = [
  'general',
  'arguments',
  'todo',
  'client_call',
  'court',
  'research',
] as const;
export const CHECKLIST_MAX_ITEMS = 200;

const limit = z.coerce.number().int().min(1).max(50).default(20);
const cursor = z.string().max(400).optional();
const boolQuery = z.enum(['true', 'false']).transform((v) => v === 'true');

/** One checklist item; ids are made by the app, unique within the note. */
export const checklistItem = z
  .object({
    id: z.string().trim().min(1).max(40),
    text: requiredLine(500, 'Item'),
    done: z.boolean(),
  })
  .strict();
export type ChecklistItem = z.infer<typeof checklistItem>;

export const checklist = z
  .array(checklistItem)
  .max(CHECKLIST_MAX_ITEMS, `A checklist can have at most ${CHECKLIST_MAX_ITEMS} items.`)
  .superRefine((items, ctx) => {
    const seen = new Set<string>();
    items.forEach((item, i) => {
      if (seen.has(item.id)) {
        ctx.addIssue({ code: 'custom', path: [i, 'id'], message: 'Item ids must be unique.' });
      }
      seen.add(item.id);
    });
  });

const title = optionalLine(200, 'Title');
const body = plainTextField(20_000, 'Body');
const ifEditedAt = z.string().datetime({ offset: true });

/** POST /v1/notes: at least a title, a body or one checklist item. */
export const createNoteBody = exactObject({
  title: title.optional(),
  body: body.optional(),
  tag: z.enum(NOTE_TAGS).optional(),
  caseId: z.string().uuid().nullable().optional(),
  pinned: z.boolean().optional(),
  checklist: checklist.optional(),
}).superRefine((v, ctx) => {
  const empty = !v.title?.trim() && !v.body?.trim() && !(v.checklist && v.checklist.length > 0);
  if (empty) {
    ctx.addIssue({
      code: 'custom',
      path: ['body'],
      message: 'Write a title, some text or a checklist item.',
    });
  }
});
export type CreateNoteBody = z.infer<typeof createNoteBody>;

/** Fields that are content: they need `ifEditedAt` and move `editedAt`. */
export const CONTENT_FIELDS = ['title', 'body', 'tag', 'caseId', 'checklist'] as const;

/**
 * PATCH /v1/notes/:id. Content fields need `ifEditedAt` (decided 16 Dec); `pinned` alone doesn't.
 */
export const patchNoteBody = exactObject(
  {
    title: title.optional(),
    body: body.optional(),
    tag: z.enum(NOTE_TAGS).optional(),
    caseId: z.string().uuid().nullable().optional(),
    checklist: checklist.optional(),
    pinned: z.boolean().optional(),
    ifEditedAt: ifEditedAt.optional(),
  },
  { atLeastOne: true },
).superRefine((v, ctx) => {
  const content = CONTENT_FIELDS.some((f) => v[f] !== undefined);
  if (content && !v.ifEditedAt) {
    ctx.addIssue({
      code: 'custom',
      path: ['ifEditedAt'],
      message: 'Send the editedAt of the note you edited.',
    });
  }
  if (!content && v.pinned === undefined) {
    ctx.addIssue({ code: 'custom', path: [], message: 'Send at least one field to change.' });
  }
});
export type PatchNoteBody = z.infer<typeof patchNoteBody>;

export const noteParams = z.object({ id: z.string().uuid() }).strict();

/** GET /v1/notes. `deleted=true` lists "Recently deleted" (newest delete first). */
export const listNotesQuery = z
  .object({
    tag: z.enum(NOTE_TAGS).optional(),
    caseId: z.string().uuid().optional(),
    q: z.string().trim().min(1).max(100).optional(),
    pinned: boolQuery.optional(),
    deleted: boolQuery.optional(),
    cursor,
    limit,
  })
  .strict();
export type ListNotesQuery = z.infer<typeof listNotesQuery>;

const futureInstant = z
  .string()
  .datetime({ offset: true })
  .transform((v) => new Date(v))
  .refine((d) => d.getTime() > Date.now(), { message: 'Pick a time in the future.' })
  .refine((d) => d.getTime() <= Date.now() + 366 * 24 * 3600_000, {
    message: 'Pick a time within a year.',
  });

/** POST /v1/notes/:id/reminder: one reminder per note; null removes it. */
export const reminderBody = exactObject({ at: futureInstant.nullable() });
export type ReminderBody = z.infer<typeof reminderBody>;

/** PUT /v1/notes/:id/voice: a finished `note_voice` upload, or null to remove it. */
export const voiceBody = exactObject({
  fileId: z.string().uuid().nullable(),
  ifEditedAt,
});
export type VoiceBody = z.infer<typeof voiceBody>;

// --- Responses ----------------------------------------------------------------------------------

export const noteSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  body: z.string(),
  tag: z.enum(NOTE_TAGS),
  case: z
    .object({ id: z.string().uuid(), caseNo: z.string().nullable(), title: z.string() })
    .nullable(),
  pinned: z.boolean(),
  checklist: z.array(z.object({ id: z.string(), text: z.string(), done: z.boolean() })),
  voice: z
    .object({
      fileId: z.string().uuid(),
      durationSec: z.number().int().nullable(),
      sizeBytes: z.number().int(),
      mime: z.string(),
    })
    .nullable(),
  reminderAt: z.string().nullable(),
  editedAt: z.string(),
  createdAt: z.string(),
  /** Set only in "Recently deleted" (`?deleted=true`). */
  deletedAt: z.string().nullable(),
});
export type Note = z.infer<typeof noteSchema>;
