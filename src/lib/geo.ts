import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { NEARBY } from '../config/nearby.js';

/** India's bounding box (with a margin), so a swapped lat/lng or a 0,0 fix is caught. */
export const INDIA_BOUNDS = { minLat: 6, maxLat: 37.5, minLng: 68, maxLng: 98 } as const;

const outside = 'Location must be inside India.';
export const latField = z.coerce
  .number({ invalid_type_error: 'Must be a number.' })
  .min(INDIA_BOUNDS.minLat, outside)
  .max(INDIA_BOUNDS.maxLat, outside);
export const lngField = z.coerce
  .number({ invalid_type_error: 'Must be a number.' })
  .min(INDIA_BOUNDS.minLng, outside)
  .max(INDIA_BOUNDS.maxLng, outside);

/** Body field `{ lat, lng }` (numbers, not strings). */
export const latLngBody = {
  lat: z.number().min(INDIA_BOUNDS.minLat, outside).max(INDIA_BOUNDS.maxLat, outside),
  lng: z.number().min(INDIA_BOUNDS.minLng, outside).max(INDIA_BOUNDS.maxLng, outside),
};

export interface LatLng {
  lat: number;
  lng: number;
}

/** A geography point for SQL (SRID 4326; PostGIS takes lng first). */
export function pointSql(p: LatLng): RawBuilder<string> {
  return sql<string>`ST_SetSRID(ST_MakePoint(${p.lng}::float8, ${p.lat}::float8), 4326)::geography`;
}

/** Rounds a distance up to the display step: 0.2 → 0.5, 1.26 → 1.5, 4 → 4. */
export function roundKm(km: number): number {
  const step = NEARBY.roundStepKm;
  return Math.max(step, Math.ceil(km / step - 1e-9) * step);
}

/** Distance in metres between two points (haversine; for checks done outside SQL). */
export function distanceM(a: LatLng, b: LatLng): number {
  const R = 6_371_008.8;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
