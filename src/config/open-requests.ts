/** Open client requests (plans/15d-open-requests.md, decided 17 Dec). Credits: config/credits.ts. */
export const OPEN_REQUESTS = {
  /** Advocates who can accept one request (copied onto the request when it is created). */
  maxAccepts: 3,
  /** How long a request stays open. */
  expiryHours: { today: 24, this_week: 3 * 24, flexible: 7 * 24 },
  /** Per client: open at once, and new ones in any 24 hours. */
  maxOpen: 2,
  maxPerDay: 3,
  /** This many requests removed by a moderator within `windowDays` → no new ones for `blockDays`. */
  removed: { limit: 2, windowDays: 90, blockDays: 30 },
  /** The home carousel. */
  homeItems: 10,
  homeRadiusKm: 10,
  /** Per advocate, per minute. */
  readsPerMinute: 60,
  acceptsPerMinute: 10,
  /** `open_request.nearby`: available advocates within radiusKm, nearest first. */
  push: {
    radiusKm: 10,
    maxAdvocates: 50,
    /** Per advocate: one per gapHours, perDay a day. */
    gapHours: 2,
    perDay: 3,
    /** India time: none from quietFrom:00 to quietUntil:00. */
    quietFrom: 21,
    quietUntil: 8,
  },
} as const;
