/** Module 18a: proxy counsel (plans/18-feed-proxy.md, FINAL DECISIONS). */
export const PROXY = {
  /** Advocates within this distance of the court match (besides primary court / district). */
  radiusKm: 10,
  /** `proxy.nearby` goes to at most this many advocates per request (nearest first). */
  pushMax: 30,
  /** neededAt must be at least this far ahead when creating / editing. */
  minLeadMinutes: 30,
  maxAheadDays: 60,
  /** From a hearing (no time on hearings): this time, India time, unless neededAt is sent. */
  defaultHearingTime: '11:00',
  /** An accepted request becomes completed this long after the hearing time if nobody says else. */
  autoCompleteHours: 48,
  /** The requester can mark a no-show within this window after the hearing time. */
  noShowWindowHours: 48,
  /** The responder can withdraw until this long before the hearing time. */
  withdrawCutoffHours: 2,
  /** Responder's diary reminder, minutes before. */
  reminderBeforeMin: [60],
  createsPerDay: 10,
  maxRunning: 10,
  acceptsPerDay: 10,
  releasesPerDay: 5,
  reportsPerDay: 20,
  matterMax: 120,
  instructionsMax: 1000,
} as const;
