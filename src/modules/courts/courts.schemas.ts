import { z } from 'zod';

/** GET /v1/courts. `q` matches court name, district or state (case-insensitive substring). */
export const listCourtsQuery = z
  .object({
    q: z.string().trim().max(100).optional(),
    cursor: z.string().max(400).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
export type ListCourtsQuery = z.infer<typeof listCourtsQuery>;

/** courts.kind CHECK values (001_schema.sql). */
export const COURT_KINDS = [
  'supreme_court',
  'high_court',
  'district_court',
  'sessions_court',
  'magistrate_court',
  'family_court',
  'tribunal',
  'consumer_commission',
  'other',
] as const;

export const courtItem = z.object({
  id: z.string().uuid(),
  name: z.string(),
  kind: z.enum(COURT_KINDS),
  district: z.string().nullable(),
  state: z.string(),
});
export type CourtItem = z.infer<typeof courtItem>;
