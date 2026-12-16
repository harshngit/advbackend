import { z } from 'zod';
import { DIARY_MAX_OFFSET_MIN, DIARY_MAX_OFFSETS } from '../../config/reminders.js';
import { exactObject } from '../../lib/exactObject.js';
import { optionalLine, plainTextField, requiredLine } from '../../lib/plainText.js';
import { isoDate } from '../courts/courts.schemas.js';

/** What GET /v1/diary merges (plans/07-diary.md §1). */
export const DIARY_KINDS = ['hearing', 'appointment', 'reminder', 'holiday'] as const;
export type DiaryKind = (typeof DIARY_KINDS)[number];
/** What the app can create: hearings go through /v1/cases/:id/hearings, holidays are court data. */
export const EVENT_KINDS = ['appointment', 'reminder'] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export const MAX_DIARY_RANGE_DAYS = 92;
export const NOTE_MAX = 2000;

/** `kind=a&kind=b` or `kind=a,b`. */
const kindList = z.preprocess(
  (v) =>
    typeof v === 'string'
      ? v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : v,
  z.array(z.enum(DIARY_KINDS)).min(1).max(DIARY_KINDS.length),
);

/** GET /v1/diary. from / to are India calendar days; at most 92 days, both ends included. */
export const diaryQuery = z
  .object({
    from: isoDate,
    to: isoDate,
    kind: kindList.optional(),
    caseId: z.string().uuid().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const days = (Date.parse(v.to) - Date.parse(v.from)) / 86_400_000;
    if (Number.isNaN(days)) return;
    if (days < 0) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: 'to must be on or after from.' });
    } else if (days + 1 > MAX_DIARY_RANGE_DAYS) {
      ctx.addIssue({
        code: 'custom',
        path: ['to'],
        message: `The range can be at most ${MAX_DIARY_RANGE_DAYS} days.`,
      });
    }
  });
export type DiaryQuery = z.infer<typeof diaryQuery>;

/** ISO 8601 date-time with Z or an offset (e.g. 2027-01-20T10:30:00+05:30); stored as UTC. */
const startsAt = z.string().datetime({
  offset: true,
  message: 'Use an ISO 8601 date-time, e.g. 2027-01-20T10:30:00+05:30.',
});

const remindBeforeMin = z
  .array(z.number().int().min(0).max(DIARY_MAX_OFFSET_MIN))
  .max(DIARY_MAX_OFFSETS, `At most ${DIARY_MAX_OFFSETS} reminders.`)
  .refine((v) => new Set(v).size === v.length, 'The same reminder time is listed twice.');

const eventFields = {
  title: requiredLine(200, 'Title'),
  startsAt,
  durationMin: z.number().int().min(1).max(1440).nullable().optional(),
  place: optionalLine(200, 'Place').optional(),
  note: plainTextField(NOTE_MAX, 'Note').nullable().optional(),
  caseId: z.string().uuid().nullable().optional(),
  remindBeforeMin: remindBeforeMin.optional(),
};

/** POST /v1/diary/events. */
export const createEventBody = exactObject({
  kind: z.enum(EVENT_KINDS),
  ...eventFields,
}).superRefine((v, ctx) => {
  if (v.kind === 'reminder' && v.durationMin != null) {
    ctx.addIssue({
      code: 'custom',
      path: ['durationMin'],
      message: 'A reminder has no duration.',
    });
  }
});
export type CreateEventBody = z.infer<typeof createEventBody>;

/** PATCH /v1/diary/events/:id: any field but kind, at least one. */
export const patchEventBody = exactObject(
  {
    ...eventFields,
    title: eventFields.title.optional(),
    startsAt: startsAt.optional(),
  },
  { atLeastOne: true },
);
export type PatchEventBody = z.infer<typeof patchEventBody>;

export const eventParams = z.object({ id: z.string().uuid() }).strict();

// --- Responses --------------------------------------------------------------------------------
const caseRef = z.object({
  id: z.string().uuid(),
  title: z.string(),
  caseNo: z.string().nullable(),
});
const courtRef = z.object({ id: z.string().uuid(), name: z.string() });

export const HEARING_ITEM_STATUSES = ['done', 'overdue', 'today', 'upcoming'] as const;

export const diaryHearing = z.object({
  purpose: z.string().nullable(),
  courtroom: z.string().nullable(),
  itemNo: z.number().int().nullable(),
  outcome: z.string().nullable(),
  status: z.enum(HEARING_ITEM_STATUSES),
  court: courtRef.nullable(),
  /** Live display-board position: always null until Module 17. */
  board: z.null(),
});

export const diaryEventPart = z.object({
  remindBeforeMin: z.array(z.number().int()),
  /** Set when the entry is the last date of a saved limitation calculation. */
  limitationCalcId: z.string().uuid().nullable(),
  /** Set when the entry is a lead's consultation or follow-up (Module 12). */
  leadId: z.string().uuid().nullable(),
  /** Set when the entry is a note's reminder (Module 13). */
  noteId: z.string().uuid().nullable(),
});

export const diaryHoliday = z.object({
  holidayKind: z.enum(['holiday', 'vacation']),
  scope: z.enum(['national', 'state', 'court']),
  state: z.string().nullable(),
  appliesTo: z.enum(['all', 'high_court', 'subordinate']),
  filingOpen: z.boolean().nullable(),
  courts: z.array(courtRef),
});

export const diaryItem = z.object({
  kind: z.enum(DIARY_KINDS),
  id: z.string().uuid(),
  date: z.string(),
  startsAt: z.string(),
  allDay: z.boolean(),
  endDate: z.string().nullable(),
  title: z.string(),
  durationMin: z.number().int().nullable(),
  place: z.string().nullable(),
  note: z.string().nullable(),
  case: caseRef.nullable(),
  hearing: diaryHearing.nullable(),
  event: diaryEventPart.nullable(),
  holiday: diaryHoliday.nullable(),
});
export type DiaryItem = z.infer<typeof diaryItem>;

export const diaryToday = z.object({
  date: z.string(),
  hearings: z.array(diaryItem),
  events: z.array(diaryItem),
  holidays: z.array(diaryItem),
});
export type DiaryToday = z.infer<typeof diaryToday>;

export const diaryEvent = z.object({
  id: z.string().uuid(),
  kind: z.enum(EVENT_KINDS),
  title: z.string(),
  startsAt: z.string(),
  durationMin: z.number().int().nullable(),
  place: z.string().nullable(),
  note: z.string().nullable(),
  case: caseRef.nullable(),
  remindBeforeMin: z.array(z.number().int()),
  limitationCalcId: z.string().uuid().nullable(),
  leadId: z.string().uuid().nullable(),
  noteId: z.string().uuid().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DiaryEvent = z.infer<typeof diaryEvent>;
