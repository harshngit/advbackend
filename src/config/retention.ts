/**
 * Retention rules in one place (plans/00-architecture.md §3.6). Purge jobs read these values; the
 * job runner that schedules them arrives with Module 9 (until then nothing is purged automatically).
 *
 * Rules owned by later modules are listed as they are built:
 *   notes (Module 13): deleted, restorable 30 days (spec-v2 §6.2)
 *   leads (Module 12): closed leads purged after a period still to be agreed (spec-v2 §5.5)
 *   sos_location_points (Module 11): 90 days (spec-v1 §12)
 */
export const RETENTION = {
  /** spec-v1 §8.1: a deleted case can be restored for 30 days, then it is purged. */
  deletedCasesDays: 30,
  /**
   * Accounts: deletion asked by the user (DELETE /v1/me) or done by an admin
   * (DELETE /v1/admin/users/:id) → data erased after 30 days. An admin delete can be undone within
   * this window (POST /v1/admin/users/:id/restore).
   */
  deletedAccountsDays: 30,
} as const;
