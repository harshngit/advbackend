import { z } from 'zod';
import {
  COURT_KINDS,
  courtSearch,
  HOLIDAY_APPLIES_TO,
  HOLIDAY_KINDS,
  HOLIDAY_SCOPES,
  MAX_HOLIDAY_RANGE_DAYS,
  SATURDAY_RULES,
  isoDate,
} from './courts.schemas.js';

/** Links must be https. Official domains are expected (*.gov.in, *.nic.in); imports warn otherwise. */
export const httpsUrl = z
  .string()
  .trim()
  .max(500)
  .url()
  .refine((v) => v.startsWith('https://'), 'Use an https:// link.');

export function isOfficialHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.endsWith('.gov.in') || host.endsWith('.nic.in');
  } catch {
    return false;
  }
}

const text = (max: number) => z.string().trim().min(1).max(max);

const courtFields = {
  name: text(200),
  kind: z.enum(COURT_KINDS),
  state: text(100),
  district: text(100).nullable(),
  city: text(100).nullable(),
  taluka: text(100).nullable(),
  address: text(500).nullable(),
  pincode: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'A 6-digit PIN code.')
    .nullable(),
  phone: text(50).nullable(),
  ecourtsCode: text(50).nullable(),
  parentCourtId: z.string().uuid().nullable(),
  location: z
    .object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })
    .strict()
    .nullable(),
  websiteUrl: httpsUrl.nullable(),
  ecourtsUrl: httpsUrl.nullable(),
  causeListUrl: httpsUrl.nullable(),
  displayBoardUrl: httpsUrl.nullable(),
  sourceUrl: httpsUrl.nullable(),
  saturdayRule: z.enum(SATURDAY_RULES),
  subordinateSaturdayRule: z.enum(SATURDAY_RULES),
  linksVerifiedAt: z.string().datetime({ offset: true }).nullable(),
  isActive: z.boolean(),
};

/** POST /v1/admin/courts: name, kind, state required; the rest optional. */
export const createCourtBody = z
  .object(courtFields)
  .partial()
  .required({ name: true, kind: true, state: true })
  .strict();
export type CreateCourtBody = z.infer<typeof createCourtBody>;

/**
 * The fields the court sync writes. Changing one by hand locks it (the sync never touches it
 * again); `lockedFields` in PATCH replaces the list, e.g. [] to hand the court back to the sync.
 */
export const SYNCED_FIELDS = {
  name: 'name',
  kind: 'kind',
  district: 'district',
  city: 'city',
  taluka: 'taluka',
  parentCourtId: 'parent_court_id',
  isActive: 'is_active',
} as const;
export type SyncedField = keyof typeof SYNCED_FIELDS;
const syncedField = z.enum(Object.keys(SYNCED_FIELDS) as [SyncedField, ...SyncedField[]]);

/** PATCH /v1/admin/courts/:id: any subset; null clears an optional field. */
export const updateCourtBody = z
  .object({ ...courtFields, lockedFields: z.array(syncedField).max(20) })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Send at least one field.');
export type UpdateCourtBody = z.infer<typeof updateCourtBody>;

export const adminCourtsQuery = z
  .object({
    q: courtSearch.optional(),
    state: z.string().trim().min(1).max(100).optional(),
    active: z.enum(['true', 'false', 'all']).default('all'),
    cursor: z.string().max(400).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
export type AdminCourtsQuery = z.infer<typeof adminCourtsQuery>;

export const adminCourt = z.object({
  id: z.string().uuid(),
  name: z.string(),
  kind: z.enum(COURT_KINDS),
  state: z.string(),
  district: z.string().nullable(),
  city: z.string().nullable(),
  taluka: z.string().nullable(),
  address: z.string().nullable(),
  pincode: z.string().nullable(),
  phone: z.string().nullable(),
  ecourtsCode: z.string().nullable(),
  parentCourtId: z.string().uuid().nullable(),
  location: z.object({ lat: z.number(), lng: z.number() }).nullable(),
  websiteUrl: z.string().nullable(),
  ecourtsUrl: z.string().nullable(),
  causeListUrl: z.string().nullable(),
  displayBoardUrl: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  saturdayRule: z.enum(SATURDAY_RULES),
  subordinateSaturdayRule: z.enum(SATURDAY_RULES),
  linksVerifiedAt: z.string().nullable(),
  isActive: z.boolean(),
  source: z.enum(['manual', 'ecourtsindia', 'csv']),
  complexName: z.string().nullable().describe('The name as the sync source writes it.'),
  external: z
    .object({
      stateCode: z.string(),
      districtCode: z.string().nullable(),
      complexCode: z.string().nullable(),
    })
    .nullable()
    .describe('Codes of the sync source; null = not linked to it.'),
  lastSyncedAt: z.string().nullable(),
  lockedFields: z.array(syncedField).describe('Fields the sync never overwrites.'),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AdminCourt = z.infer<typeof adminCourt>;

/** POST /v1/admin/court-holidays. */
export const createHolidayBody = z
  .object({
    date: isoDate,
    endDate: isoDate.nullable().optional(),
    name: text(200),
    kind: z.enum(HOLIDAY_KINDS).default('holiday'),
    scope: z.enum(HOLIDAY_SCOPES),
    state: text(100).optional(),
    courtId: z.string().uuid().optional(),
    appliesTo: z.enum(HOLIDAY_APPLIES_TO).default('all'),
    filingOpen: z.boolean().nullable().optional(),
    sourceUrl: httpsUrl.nullable().optional(),
  })
  .strict();
export type CreateHolidayBody = z.infer<typeof createHolidayBody>;

export const holidayIdParams = z.object({ id: z.string().uuid() }).strict();

/** GET /v1/admin/court-holidays: everything in the range unless state / courtId narrow it. */
export const adminHolidaysQuery = z
  .object({
    from: isoDate,
    to: isoDate,
    state: z.string().trim().min(1).max(100).optional(),
    courtId: z.string().uuid().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const days = (Date.parse(v.to) - Date.parse(v.from)) / 86_400_000;
    if (days < 0 || days >= MAX_HOLIDAY_RANGE_DAYS) {
      ctx.addIssue({
        code: 'custom',
        path: ['to'],
        message: `to must be on or after from, at most ${MAX_HOLIDAY_RANGE_DAYS} days.`,
      });
    }
  });
export type AdminHolidaysQuery = z.infer<typeof adminHolidaysQuery>;

/** ?apply=true writes; anything else is a preview. */
export const importQuery = z.object({ apply: z.enum(['true', 'false']).default('false') }).strict();
export type ImportQuery = z.infer<typeof importQuery>;

export const importResult = z.object({
  applied: z.boolean(),
  summary: z.object({
    rows: z.number().int(),
    create: z.number().int(),
    update: z.number().int(),
    unchanged: z.number().int(),
    errors: z.number().int(),
  }),
  rows: z.array(
    z.object({
      row: z.number().int(),
      action: z.enum(['create', 'update', 'unchanged', 'error']),
      key: z.string(),
      changes: z.array(z.string()),
      errors: z.array(z.object({ field: z.string(), message: z.string() })),
      warnings: z.array(z.string()),
    }),
  ),
});
export type ImportResult = z.infer<typeof importResult>;
export type ImportRowResult = ImportResult['rows'][number];

export const COURT_CSV_COLUMNS = [
  'name',
  'kind',
  'state',
  'district',
  'city',
  'address',
  'pincode',
  'phone',
  'ecourts_code',
  'parent_name',
  'parent_state',
  'lat',
  'lng',
  'website_url',
  'ecourts_url',
  'cause_list_url',
  'display_board_url',
  'saturday_rule',
  'subordinate_saturday_rule',
  'is_active',
  'source_url',
  'links_verified_on',
] as const;

export const HOLIDAY_CSV_COLUMNS = [
  'date',
  'end_date',
  'name',
  'kind',
  'scope',
  'state',
  'court_name',
  'court_state',
  'applies_to',
  'filing_open',
  'source_url',
] as const;

export const IMPORT_MAX_ROWS = 2000;
