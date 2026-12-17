import { z } from 'zod';
import { NEARBY } from '../../config/nearby.js';
import { PRACTICE_AREAS } from '../../config/practice-areas.js';
import { latField, latLngBody, lngField } from '../../lib/geo.js';
import { courtItem } from '../courts/courts.schemas.js';

const limit = z.coerce.number().int().min(1).max(50).default(20);
const boolQuery = z.enum(['true', 'false']).transform((v) => v === 'true');

/** PUT /v1/advocates/me/location */
export const putLocationBody = z
  .object({
    ...latLngBody,
    accuracyM: z.number().min(0).max(5000).nullish(),
    recordedAt: z.string().datetime({ offset: true }).nullish(),
  })
  .strict();
export type PutLocationBody = z.infer<typeof putLocationBody>;

export const locationResponse = z.object({
  stored: z.boolean(),
  freshUntil: z.string().datetime().nullable(),
});

/** PUT /v1/advocates/me/availability: any subset, at least one. */
export const putAvailabilityBody = z
  .object({
    available: z.boolean(),
    sosRadiusKm: z.number().int().min(1).max(10),
    locationSharing: z.boolean(),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Send at least one field.');
export type PutAvailabilityBody = z.infer<typeof putAvailabilityBody>;

export const availabilityResponse = z.object({
  available: z.boolean(),
  sosRadiusKm: z.number().int(),
  locationSharing: z.boolean(),
  liveLocationFreshUntil: z.string().datetime().nullable(),
});

/** chamberLocation on PATCH /v1/advocates/me (from Google Places in the app); null clears. */
export const chamberLocationField = z
  .object({
    ...latLngBody,
    area: z.string().trim().min(2).max(120),
    /** City / locality text from the Places result (used by the `area` search). */
    city: z.string().trim().min(2).max(120).nullish(),
    placeId: z.string().trim().min(1).max(300).nullish(),
  })
  .strict()
  .nullable();

const optionalLatLng = {
  lat: latField.optional(),
  lng: lngField.optional(),
};
const latLngTogether = (v: { lat?: number; lng?: number }, ctx: z.RefinementCtx) => {
  if ((v.lat === undefined) !== (v.lng === undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [v.lat === undefined ? 'lat' : 'lng'],
      message: 'Send lat and lng together.',
    });
  }
};

/** One or more practice areas: `practiceArea=civil&practiceArea=family` or `practiceArea=civil,family`. */
const practiceAreasQuery = z.preprocess(
  (v) =>
    (Array.isArray(v) ? v : [v])
      .flatMap((x) => (typeof x === 'string' ? x.split(',') : [x]))
      .map((x) => (typeof x === 'string' ? x.trim() : x))
      .filter((x) => x !== ''),
  z.array(z.enum(PRACTICE_AREAS)).min(1).max(PRACTICE_AREAS.length),
);

/** Shared optional filters for nearby and search (combinable). */
const directoryFilters = {
  q: z.string().trim().min(2).max(80).optional(),
  practiceArea: practiceAreasQuery.optional(),
  courtId: z.string().uuid().optional(),
  language: z.string().trim().min(2).max(40).optional(),
  /** Case-insensitive partial match on the chamber area / city text, e.g. "Kothrud". */
  area: z.string().trim().min(2).max(80).optional(),
};

export const nearbyQuery = z
  .object({
    ...optionalLatLng,
    /** Where lat/lng came from: the device GPS or a place the user picked. Logging only. */
    origin: z.enum(['gps', 'place']).optional(),
    radiusKm: z.coerce
      .number()
      .refine((v) => (NEARBY.radiusOptionsKm as readonly number[]).includes(v), {
        message: `radiusKm must be one of ${NEARBY.radiusOptionsKm.join(', ')}.`,
      })
      .default(NEARBY.defaultRadiusKm),
    ...directoryFilters,
    cursor: z.string().max(500).optional(),
    limit,
  })
  .strict()
  .superRefine((v, ctx) => {
    latLngTogether(v, ctx);
    if (v.lat === undefined && v.lng === undefined && v.area === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['lat'],
        message: 'Send lat and lng, or area.',
      });
    }
  });
export type NearbyQuery = z.infer<typeof nearbyQuery>;

export const searchQuery = z
  .object({
    ...directoryFilters,
    available: boolQuery.optional(),
    ...optionalLatLng,
    cursor: z.string().max(500).optional(),
    limit,
  })
  .strict()
  .superRefine(latLngTogether);
export type SearchQuery = z.infer<typeof searchQuery>;

export const idParams = z.object({ id: z.string().uuid() });
export const profileQuery = z.object(optionalLatLng).strict().superRefine(latLngTogether);
export type ProfileQuery = z.infer<typeof profileQuery>;

/** One advocate in Nearby / search. Never coordinates, phone or email. */
export const advocateCard = z.object({
  id: z.string().uuid(),
  name: z.string().nullable(),
  photoUrl: z.string().url().nullable(),
  verified: z.literal(true),
  yearsAtBar: z.number().int().nullable(),
  practiceAreas: z.array(z.enum(PRACTICE_AREAS)),
  primaryCourt: courtItem.nullable(),
  area: z.string().nullable(),
  available: z.boolean(),
  distanceKm: z
    .number()
    .nullable()
    .describe('Rounded up to 0.5 km (0.5 = within 0.5 km). Null when no location is known.'),
});
export type AdvocateCard = z.infer<typeof advocateCard>;

export const publicProfile = advocateCard.extend({
  bio: z.string().nullable(),
  languages: z.array(z.string()),
  barAssociation: z.string().nullable(),
  stats: z.object({ sosResponded: z.number().int() }),
  /** Careers badge: only in answers to verified advocates, never to clients. */
  openToWork: z.boolean().optional(),
  hasResume: z.boolean().optional(),
});
export type PublicProfile = z.infer<typeof publicProfile>;
