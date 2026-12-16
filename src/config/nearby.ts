/**
 * Nearby / search / live location rules (plans/14-nearby.md §2). Values from spec-v1 §6.2 and §12.
 */
export const NEARBY = {
  /** A live location counts for Nearby and SOS while it is younger than this. */
  liveFreshMinutes: 30,
  /** Live rows untouched this long are deleted by the locations.cleanup job. */
  liveKeepHours: 24,
  /** Nearby radius: one of these (km). */
  radiusOptionsKm: [2, 5, 10, 25],
  defaultRadiusKm: 10,
  /** Distances are shown rounded to this step (km); anything closer shows as one step. */
  roundStepKm: 0.5,
  /** Live points are snapped to this grid (degrees, ~1.1 km) before any distance is computed. */
  gridDeg: 0.01,
  /** Points less accurate than this are stored but never used for SOS. */
  sosMaxAccuracyM: 1000,
  /** "N verified advocates" count is capped at this. */
  totalCap: 500,
  /** Per user, per minute (spec-v1 §12: search 30/min). */
  searchPerMinute: 30,
  locationPerMinute: 12,
} as const;
