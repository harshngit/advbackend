/**
 * Retention rules in one place (plans/00-architecture.md §3.6). Purge jobs (src/jobs/jobs.ts) read
 * these values. With PURGE_MODE=report (the default) they only record what they would delete.
 *
 * Rules owned by later modules are listed as they are built:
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
  /** Module 12: a deleted lead can be restored for 30 days, then it is purged (decided 16 Dec). */
  deletedLeadsDays: 30,
  /**
   * Module 12 (spec-v2 §5.5, decided 16 Dec): closed leads are purged 24 months after closing.
   * Retained leads are kept while their case exists, then follow the same rule.
   */
  closedLeadsMonths: 24,
  /** Module 13 (spec-v2 §6.2): a deleted note can be restored for 30 days, then it is purged. */
  deletedNotesDays: 30,
  /**
   * Module 15a (decided 17 Dec): ended consultation requests (declined, withdrawn, expired…) are
   * purged 24 months after they ended. Their lead follows the lead rules.
   */
  endedConsultationsMonths: 24,
  /** Module 9: push delivery records (who was sent what, when). */
  notificationDeliveriesDays: 90,
  /** Module 19 (decided 17 Dec): an applicant's CV + note, after the listing closed. */
  applicationCvDays: 180,
  /** Module 19: closed listings with their applications. */
  closedJobsMonths: 24,
  /** Module 19: listings their poster deleted (the CVs go at once). */
  deletedJobsDays: 30,
  /** Module 15d: ended open client requests (the leads and chats they created stay). */
  endedOpenRequestsDays: 180,
  /** Website contact form: submissions marked spam, from when they were sent. */
  contactSpamDays: 30,
  /** Website contact form: every other submission, from when it was sent. */
  contactSubmissionsMonths: 24,
  /** Module 16: chat uploads that were never sent, or whose message was deleted. */
  unusedChatFilesDays: 7,
  /** Module 16: push-only rows (chat; never shown, so never read): with their deliveries. */
  hiddenNotificationsDays: 90,
  /** Module 9: in-app notifications already read. Unread ones are kept. */
  readNotificationsDays: 180,
} as const;
