/** Careers limits (plans/19-careers.md, final decisions 17 Dec), in one place. */
export const CAREERS = {
  /** A listing without a last date closes this many days after it goes live. */
  defaultOpenDays: 30,
  /** The last date to apply can be at most this far away. */
  maxApplyByDays: 90,
  /** Listings waiting for review or live, per poster. */
  maxOpenListings: 10,
  newListingsPerDay: 5,
  reportsPerDay: 20,
  applicationsPerDay: 20,
  /** The public résumé link (JSON + page), per IP. */
  publicResumePerMin: 30,
} as const;
