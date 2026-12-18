/** Module 18b/18c: network feed limits (plans/18-feed-proxy.md B-c, FINAL DECISIONS). */
export const FEED = {
  bodyMax: 3000,
  commentMax: 1000,
  tagsMax: 10,
  tagMax: 30,
  mediaMax: 4,
  postsPerDay: 10,
  commentsPerHour: 30,
  likesPerHour: 200,
  reportsPerDay: 20,
  /** Different reporters that hide a post or comment until a moderator decides. */
  autoHideReporters: 3,
  /** Retention (purge.feed). */
  deletedPurgeDays: 30,
  removedPurgeDays: 180,
  digestKeepDays: 7,
  // 18c
  followsPerDay: 50,
  connectRequestsPerDay: 30,
  maxPendingOutgoing: 200,
  declinedResendDays: 30,
  suggestionsMax: 20,
} as const;

/** Community guidelines (placeholder until the final text). The accepted version is stored. */
export const FEED_GUIDELINES = {
  version: '2026-12-placeholder',
  text: 'Guidelines coming soon',
} as const;

/**
 * Swear words refused in posts and comments (English + Hindi transliteration), matched as whole
 * words, case-insensitive. Kept short on purpose; moderators handle the rest through reports.
 */
export const BLOCKED_WORDS = [
  'fuck',
  'fucking',
  'fucker',
  'shit',
  'bitch',
  'bastard',
  'asshole',
  'motherfucker',
  'chutiya',
  'chutiye',
  'madarchod',
  'behenchod',
  'bhenchod',
  'bhosdike',
  'bhosdi',
  'gandu',
  'randi',
  'harami',
  'lavda',
  'lauda',
] as const;
