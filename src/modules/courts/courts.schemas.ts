import { z } from 'zod';
import { COURT_KINDS, type CourtKind } from '../../config/court-kinds.js';

/** courts.kind CHECK values (001_schema.sql). */
export { COURT_KINDS, type CourtKind };

/**
 * courts.saturday_rule (006: the High Court / Supreme Court's own Saturdays) and
 * courts.subordinate_saturday_rule (007: the Saturdays of the courts under that High Court).
 */
export const SATURDAY_RULES = [
  'all_working',
  'all_closed',
  'second_fourth_closed',
  'first_third_closed',
  'unknown',
] as const;
export type SaturdayRule = (typeof SATURDAY_RULES)[number];

export const HOLIDAY_KINDS = ['holiday', 'vacation'] as const;
export type HolidayKind = (typeof HOLIDAY_KINDS)[number];
export const HOLIDAY_SCOPES = ['national', 'state', 'court'] as const;
export type HolidayScope = (typeof HOLIDAY_SCOPES)[number];
export const HOLIDAY_APPLIES_TO = ['all', 'high_court', 'subordinate'] as const;
export type HolidayAppliesTo = (typeof HOLIDAY_APPLIES_TO)[number];

/** A calendar date, YYYY-MM-DD, that really exists (2026-02-30 is refused). */
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the format YYYY-MM-DD.')
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'Not a real date.');

/** `kind=a&kind=b` or `kind=a,b`. */
const kindList = z.preprocess(
  (v) =>
    typeof v === 'string'
      ? v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : v,
  z.array(z.enum(COURT_KINDS)).min(1).max(COURT_KINDS.length),
);

/** A search text: 2+ characters; an empty one means "no search". */
export const courtSearch = z
  .string()
  .trim()
  .max(100)
  .refine((v) => v.length !== 1, 'Type at least 2 characters.');

/**
 * GET /v1/courts. Every word of `q` must be in the name, district, taluka, city or state; the other
 * filters are exact (any case).
 */
export const listCourtsQuery = z
  .object({
    q: courtSearch.optional(),
    state: z.string().trim().min(1).max(100).optional(),
    district: z.string().trim().min(1).max(100).optional(),
    kind: kindList.optional(),
    highCourtId: z.string().uuid().optional(),
    hasLiveStream: z
      .enum(['true', 'false'])
      .optional()
      .describe('true = only courts with an official live-stream link (Module 17-4b)'),
    cursor: z.string().max(400).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
export type ListCourtsQuery = z.infer<typeof listCourtsQuery>;

export const courtIdParams = z.object({ id: z.string().uuid() }).strict();

const courtRef = z.object({ id: z.string().uuid(), name: z.string() });

/** The one court shape every module returns (courts list, advocate profile, admin review). */
export const courtItem = z.object({
  id: z.string().uuid(),
  name: z.string(),
  kind: z.enum(COURT_KINDS),
  district: z.string().nullable(),
  state: z.string(),
  city: z.string().nullable(),
  taluka: z.string().nullable(),
  highCourt: courtRef
    .nullable()
    .describe('The High Court (or bench) this court comes under; null when unknown or none.'),
});
export type CourtItem = z.infer<typeof courtItem>;

/** Module 17-4d: one official link of a court, light (no discovery details). */
export const LIVE_LINK_TYPES = ['live_stream', 'vc_link', 'display_board'] as const;
export const liveLink = z.object({
  title: z.string(),
  url: z.string(),
  type: z.enum(LIVE_LINK_TYPES),
  platform: z.enum(['website', 'youtube']).describe('youtube → open in the YouTube app'),
  note: z.string().nullable(),
});
export type LiveLink = z.infer<typeof liveLink>;
/** Links grouped by type, in app order: Watch live, Join hearing (VC), Live case status. */
export const liveLinksByType = z.object({
  live_stream: z.array(liveLink).describe('"Watch live"'),
  vc_link: z.array(liveLink).describe('"Join hearing (VC)"'),
  display_board: z.array(liveLink).describe('"Live case status"'),
});
export type LiveLinksByType = z.infer<typeof liveLinksByType>;
export const liveFields = {
  hasLiveStream: z.boolean().describe('At least one active official link (any type).'),
  liveStreams: liveLinksByType.describe('Empty arrays when none.'),
};
/** A court item plus its live links (court lists in the app). */
export const courtItemLive = courtItem.extend(liveFields);
export type CourtItemLive = z.infer<typeof courtItemLive>;

export const courtDetail = courtItem.extend({
  ...liveFields,
  address: z.string().nullable(),
  pincode: z.string().nullable(),
  phone: z.string().nullable(),
  location: z.object({ lat: z.number(), lng: z.number() }).nullable(),
  links: z.object({
    court: z.object({
      website: z.string().nullable(),
      ecourts: z.string().nullable(),
      causeList: z.string().nullable(),
      displayBoard: z.string().nullable(),
    }),
    highCourt: courtRef
      .extend({ website: z.string().nullable(), causeList: z.string().nullable() })
      .nullable(),
    supremeCourt: courtRef.extend({ website: z.string().nullable() }).nullable(),
  }),
  linksVerifiedAt: z.string().nullable(),
});
export type CourtDetail = z.infer<typeof courtDetail>;

export const courtHolidaysQuery = z
  .object({ year: z.coerce.number().int().min(2000).max(2100).optional() })
  .strict();
export type CourtHolidaysQuery = z.infer<typeof courtHolidaysQuery>;

export const MAX_HOLIDAY_RANGE_DAYS = 366;

/** GET /v1/holidays. Without courtId: national rows, plus that state's rows when state is given. */
export const holidaysQuery = z
  .object({
    from: isoDate,
    to: isoDate,
    state: z.string().trim().min(1).max(100).optional(),
    courtId: z.string().uuid().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const days = (Date.parse(v.to) - Date.parse(v.from)) / 86_400_000;
    if (days < 0) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: 'to must be on or after from.' });
    } else if (days >= MAX_HOLIDAY_RANGE_DAYS) {
      ctx.addIssue({
        code: 'custom',
        path: ['to'],
        message: `The range can be at most ${MAX_HOLIDAY_RANGE_DAYS} days.`,
      });
    }
  });
export type HolidaysQuery = z.infer<typeof holidaysQuery>;

export const holidayItem = z.object({
  id: z.string().uuid(),
  date: z.string(),
  endDate: z.string().nullable().describe('Last day of a range; null = one day.'),
  name: z.string(),
  kind: z.enum(HOLIDAY_KINDS),
  scope: z.enum(HOLIDAY_SCOPES),
  state: z.string().nullable(),
  courtId: z.string().uuid().nullable(),
  appliesTo: z.enum(HOLIDAY_APPLIES_TO),
  filingOpen: z
    .boolean()
    .nullable()
    .describe('Vacations only: is the registry open for filing? null = unknown.'),
  sourceUrl: z.string().nullable(),
});
export type HolidayItem = z.infer<typeof holidayItem>;
