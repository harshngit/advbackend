import { sql } from 'kysely';
import { env } from '../config/env.js';
import { RETENTION } from '../config/retention.js';
import { db } from '../db/kysely.js';
import { istDateOf, istDateTimeToUtc, addCalendarDays } from '../lib/istDate.js';
import { NEARBY } from '../config/nearby.js';
import { deleteStaleLiveLocations } from '../modules/advocates/locations.repo.js';
import { countCareersToPurge, purgeCareers } from '../modules/careers/careers.retention.js';
import { expireJobs } from '../modules/careers/careers.service.js';
import { backfillStartingCredits, checkBalances } from '../modules/credits/credits.service.js';
import {
  countOpenRequestsToPurge,
  purgeOpenRequests,
} from '../modules/open-requests/open-requests.jobs.js';
import { purgeDeletedCases } from '../modules/cases/cases.repo.js';
import { countLeadsToPurge, purgeLeads } from '../modules/leads/leads.repo.js';
import { countNotesToPurge } from '../modules/my-notes/notes.repo.js';
import { purgeExpiredNotes } from '../modules/my-notes/notes.service.js';
import { runSosRetention } from '../modules/sos/sos.retention.js';
import {
  runVerificationRetention,
  VERIFICATION_RETENTION_DAYS,
} from '../modules/enrolment/enrolment.retention.js';
import { PENDING_MAX_AGE_HOURS, runFileCleanup } from '../modules/files/files.cleanup.js';
import { runVerificationOverdue } from '../modules/notifications/admin-notify.js';
import { runCourtSyncJob } from '../modules/courts/sync/run.js';
import { countOrdersToPurge, purgeOrders } from '../modules/court-data/orders.js';
import { runCauseListCheck } from '../modules/court-data/listings.js';
import { startDirectoryRun } from '../modules/court-data/directory.js';
import { runStreamDiscovery } from '../modules/court-data/stream-discovery.js';
import { providerEnabled } from '../modules/court-data/provider/gate.js';
import { countSearchCacheToPurge, purgeSearchCache } from '../modules/court-data/search.js';
import { countChatToPurge, purgeChat } from '../modules/chat/chat.retention.js';
import { countFeedToPurge, purgeFeed } from '../modules/feed/feed.service.js';
import { LEGAL_NEWS } from '../config/legal-news.js';
import { runNewsImport } from '../modules/library/news.import.js';
import { runGnewsImport } from '../modules/library/news.gnews.js';
import { GNEWS } from '../config/legal-news-gnews.js';
import { countNewsToPurge, purgeNews } from '../modules/library/library.service.js';
import { countProxyToPurge, purgeProxy } from '../modules/proxy/proxy.service.js';
import {
  countContactToPurge,
  purgeContactSubmissions,
} from '../modules/website/contact.service.js';
import { countAccountsToPurge, purgeAccounts } from './purge-accounts.js';
import {
  countConsultationsToPurge,
  purgeEndedConsultations,
} from '../modules/consultations/consultations.service.js';

/**
 * Periodic jobs (plans/09-notifications.md §2.1). Times are India time. Destructive jobs obey
 * PURGE_MODE: `report` (default) only counts what they WOULD delete; `delete` deletes.
 * Each run is recorded in `job_runs` (GET /v1/admin/jobs).
 */
export type Schedule =
  | { kind: 'daily'; at: string }
  /** everyHours: only India hours divisible by it (e.g. 3 → 00, 03, 06 … IST). */
  | { kind: 'hourly'; minute: number; everyHours?: number }
  /** day: 0 = Sunday … 6 = Saturday (India time). */
  | { kind: 'weekly'; day: number; at: string };
export type PurgeMode = 'report' | 'delete';

export interface PeriodicJob {
  name: string;
  description: string;
  schedule: Schedule;
  enabled: boolean;
  destructive: boolean;
  run: (mode: PurgeMode) => Promise<Record<string, unknown>>;
}

const daysAgo = (days: number) => sql<Date>`now() - make_interval(days => ${days})`;
const count = async (q: Promise<{ n: string | number | bigint } | undefined>) =>
  Number((await q)?.n ?? 0);

export const PERIODIC_JOBS: PeriodicJob[] = [
  {
    name: 'purge.accounts',
    description: `Erase accounts whose deletion is older than ${RETENTION.deletedAccountsDays} days`,
    schedule: { kind: 'daily', at: '03:00' },
    enabled: true,
    destructive: true,
    run: async (mode) => {
      const due = await countAccountsToPurge();
      if (mode === 'report') return { wouldDelete: due.count, sampleIds: due.sampleIds };
      return { ...(await purgeAccounts()), due: due.count };
    },
  },
  {
    name: 'purge.cases',
    description: `Erase cases deleted more than ${RETENTION.deletedCasesDays} days ago`,
    schedule: { kind: 'daily', at: '03:15' },
    enabled: true,
    destructive: true,
    run: async (mode) => {
      if (mode === 'report') {
        const n = await count(
          db
            .selectFrom('cases')
            .select(sql<string>`count(*)`.as('n'))
            .where('deleted_at', 'is not', null)
            .where('deleted_at', '<=', daysAgo(RETENTION.deletedCasesDays))
            .executeTakeFirst(),
        );
        return { wouldDelete: n };
      }
      return { deleted: await purgeDeletedCases(db) };
    },
  },
  {
    name: 'purge.leads',
    description:
      `Erase leads deleted more than ${RETENTION.deletedLeadsDays} days ago, and closed leads ` +
      `${RETENTION.closedLeadsMonths} months after closing (retained: once their case is gone)`,
    schedule: { kind: 'daily', at: '03:20' },
    enabled: true,
    destructive: true,
    run: async (mode) => {
      if (mode === 'report') return { wouldDelete: await countLeadsToPurge(db) };
      return { deleted: await purgeLeads(db) };
    },
  },
  {
    name: 'purge.notes',
    description:
      `Erase notes deleted more than ${RETENTION.deletedNotesDays} days ago (their voice files ` +
      'are released: soft delete + quota back; files.cleanup removes the bytes)',
    schedule: { kind: 'daily', at: '03:25' },
    enabled: true,
    destructive: true,
    run: async (mode) => {
      if (mode === 'report') return { wouldDelete: await countNotesToPurge(db) };
      return purgeExpiredNotes();
    },
  },
  {
    name: 'purge.consultations',
    description:
      `Erase consultation requests ${RETENTION.endedConsultationsMonths} months after they ended ` +
      '(declined, withdrawn, expired); their lead follows the lead rules',
    schedule: { kind: 'daily', at: '03:30' },
    enabled: true,
    destructive: true,
    run: async (mode) => {
      if (mode === 'report') return { wouldDelete: await countConsultationsToPurge() };
      return { deleted: await purgeEndedConsultations() };
    },
  },
  {
    name: 'credits.starting',
    description:
      'Give starting credits to advocates verified before credits existed (once per number)',
    schedule: { kind: 'daily', at: '02:50' },
    enabled: true,
    destructive: false,
    run: async () => ({ ...(await backfillStartingCredits()) }),
  },
  {
    name: 'credits.check',
    description: 'Compare every credit balance with the sum of its ledger (reports, never repairs)',
    schedule: { kind: 'daily', at: '02:55' },
    enabled: true,
    destructive: false,
    run: async () => ({ ...(await checkBalances()) }),
  },
  {
    name: 'jobs.expire',
    description: 'Close job listings whose last date to apply has passed',
    schedule: { kind: 'hourly', minute: 5 },
    enabled: true,
    destructive: false,
    run: async () => ({ ...(await expireJobs()) }),
  },
  {
    name: 'purge.open_requests',
    description: `Erase open client requests ${RETENTION.endedOpenRequestsDays} days after they ended (their leads and chats stay)`,
    schedule: { kind: 'daily', at: '03:50' },
    enabled: true,
    destructive: true,
    run: async (mode) => {
      if (mode === 'report') return countOpenRequestsToPurge();
      return purgeOpenRequests();
    },
  },
  {
    name: 'purge.proxy',
    description: 'Erase proxy requests 180 days after their hearing time once they ended',
    schedule: { kind: 'daily', at: '03:55' },
    enabled: true,
    destructive: true,
    run: async (mode) => {
      if (mode === 'report') return countProxyToPurge();
      return purgeProxy();
    },
  },
  {
    name: 'purge.feed',
    description:
      'Erase posts / comments 30 days after their author deleted them (180 days after a moderator ' +
      'removed them), sent digest items after 7 days, declined connections after 30 days',
    schedule: { kind: 'daily', at: '04:05' },
    enabled: true,
    destructive: true,
    run: async (mode) => {
      if (mode === 'report') return countFeedToPurge();
      return purgeFeed();
    },
  },
  {
    name: 'purge.careers',
    description:
      `Erase applicants' CVs ${RETENTION.applicationCvDays} days after a listing closed, closed ` +
      `listings after ${RETENTION.closedJobsMonths} months, deleted ones after ${RETENTION.deletedJobsDays} days`,
    schedule: { kind: 'daily', at: '03:40' },
    enabled: true,
    destructive: true,
    run: async (mode) => {
      if (mode === 'report') return countCareersToPurge();
      return purgeCareers();
    },
  },
  {
    name: 'purge.chat',
    description:
      'Erase chats nobody is in any more, text left by deleted accounts, and chat uploads not used ' +
      `for ${RETENTION.unusedChatFilesDays} days (files.cleanup removes the bytes)`,
    schedule: { kind: 'daily', at: '03:35' },
    enabled: true,
    destructive: true,
    run: async (mode) => {
      if (mode === 'report') return countChatToPurge();
      return purgeChat();
    },
  },
  {
    name: 'retention.verification',
    description: `Delete verification documents ${VERIFICATION_RETENTION_DAYS} days after the decision`,
    schedule: { kind: 'daily', at: '03:30' },
    enabled: true,
    destructive: true,
    run: async (mode) => {
      if (mode === 'report') {
        const n = await count(
          db
            .selectFrom('verification_submissions')
            .select(sql<string>`count(*)`.as('n'))
            .where('status', 'in', ['approved', 'rejected'])
            .where('documents_purged_at', 'is', null)
            .where('reviewed_at', '<', daysAgo(VERIFICATION_RETENTION_DAYS))
            .executeTakeFirst(),
        );
        return { wouldPurgeSubmissions: n };
      }
      return { ...(await runVerificationRetention()) };
    },
  },
  {
    name: 'retention.notifications',
    description:
      `Delete push delivery records after ${RETENTION.notificationDeliveriesDays} days, read ` +
      `notifications after ${RETENTION.readNotificationsDays} days and push-only rows (chat) after ` +
      `${RETENTION.hiddenNotificationsDays} days`,
    schedule: { kind: 'daily', at: '03:45' },
    enabled: true,
    destructive: true,
    run: async (mode) => {
      const deliveries = db
        .selectFrom('notification_deliveries')
        .where('created_at', '<', daysAgo(RETENTION.notificationDeliveriesDays));
      const read = db
        .selectFrom('notifications')
        .where('read_at', 'is not', null)
        .where('read_at', '<', daysAgo(RETENTION.readNotificationsDays));
      const hidden = db
        .selectFrom('notifications')
        .where('in_list', '=', false)
        .where('created_at', '<', daysAgo(RETENTION.hiddenNotificationsDays));
      if (mode === 'report') {
        return {
          wouldDeleteDeliveries: await count(
            deliveries.select(sql<string>`count(*)`.as('n')).executeTakeFirst(),
          ),
          wouldDeleteReadNotifications: await count(
            read.select(sql<string>`count(*)`.as('n')).executeTakeFirst(),
          ),
          wouldDeleteHiddenNotifications: await count(
            hidden.select(sql<string>`count(*)`.as('n')).executeTakeFirst(),
          ),
        };
      }
      const d = await db
        .deleteFrom('notification_deliveries')
        .where('created_at', '<', daysAgo(RETENTION.notificationDeliveriesDays))
        .executeTakeFirst();
      const n = await db
        .deleteFrom('notifications')
        .where('read_at', 'is not', null)
        .where('read_at', '<', daysAgo(RETENTION.readNotificationsDays))
        .executeTakeFirst();
      const h = await db
        .deleteFrom('notifications')
        .where('in_list', '=', false)
        .where('created_at', '<', daysAgo(RETENTION.hiddenNotificationsDays))
        .executeTakeFirst();
      return {
        deletedDeliveries: Number(d.numDeletedRows),
        deletedReadNotifications: Number(n.numDeletedRows),
        deletedHiddenNotifications: Number(h.numDeletedRows),
      };
    },
  },
  {
    name: 'files.cleanup',
    description:
      'Remove soft-deleted files and uploads never confirmed (the server cron also runs this today)',
    schedule: { kind: 'hourly', minute: 15 },
    enabled: true,
    destructive: true,
    run: async (mode) => {
      if (mode === 'report') {
        const [pending, softDeleted] = await Promise.all([
          count(
            db
              .selectFrom('files')
              .select(sql<string>`count(*)`.as('n'))
              .where('upload_status', '=', 'pending')
              .where('deleted_at', 'is', null)
              .where(
                'created_at',
                '<',
                sql<Date>`now() - make_interval(hours => ${PENDING_MAX_AGE_HOURS})`,
              )
              .executeTakeFirst(),
          ),
          count(
            db
              .selectFrom('files')
              .select(sql<string>`count(*)`.as('n'))
              .where('deleted_at', 'is not', null)
              .executeTakeFirst(),
          ),
        ]);
        return { wouldRemoveStalePending: pending, wouldRemoveSoftDeleted: softDeleted };
      }
      return { ...(await runFileCleanup()) };
    },
  },
  {
    name: 'locations.cleanup',
    description: `Delete advocate live locations not updated for ${NEARBY.liveKeepHours} h (privacy)`,
    schedule: { kind: 'hourly', minute: 25 },
    enabled: true,
    // Live points are useless after 30 min and kept only for privacy reasons: runs in report mode too.
    destructive: false,
    run: async () => ({ deleted: await deleteStaleLiveLocations(db, NEARBY.liveKeepHours, false) }),
  },
  {
    name: 'retention.sos',
    description:
      'SOS: create location partitions ahead; delete location points after 90 days and anonymous incident summaries after 7 years',
    schedule: { kind: 'daily', at: '02:30' },
    enabled: true,
    destructive: true,
    run: async (mode) => ({ ...(await runSosRetention(mode)) }),
  },
  {
    name: 'verification.overdue',
    description: 'Tell verifiers + supers about submissions waiting more than 24 h (once each)',
    schedule: { kind: 'hourly', minute: 5 },
    enabled: true,
    destructive: false,
    run: async () => ({ ...(await runVerificationOverdue()) }),
  },
  {
    name: 'purge.legal_news',
    description: 'Imported news: rejected > 30 days, never reviewed (pending) > 14 days',
    schedule: { kind: 'daily', at: '04:15' },
    enabled: true,
    destructive: true,
    run: async (mode) => (mode === 'delete' ? await purgeNews() : await countNewsToPurge()),
  },
  {
    name: 'legal_news.import',
    description:
      'Legal news import (LEGAL_NEWS_PROVIDER; off when none): pending items for moderator review, daily credit cap',
    schedule: { kind: 'hourly', minute: LEGAL_NEWS.minute, everyHours: LEGAL_NEWS.everyHours },
    // NewsData stays in code but is no longer scheduled (GNews replaced it).
    enabled: false,
    destructive: false,
    run: async () => ({ ...(await runNewsImport()) }),
  },
  {
    name: 'legal_news.gnews_import',
    description:
      'Legal news from GNews (LEGAL_NEWS_PROVIDER=gnews + key file): 6 searches + nation and sports headlines (8 calls), our filter, auto-publish, daily call cap (UTC)',
    schedule: { kind: 'hourly', minute: GNEWS.minute, everyHours: GNEWS.everyHours },
    enabled: env.LEGAL_NEWS_PROVIDER === 'gnews' && Boolean(env.GNEWS_API_KEY_FILE),
    destructive: false,
    run: async () => {
      const r = await runGnewsImport();
      return {
        callsUsed: r.callsUsed,
        callsToday: r.callsToday,
        fetched: r.fetched,
        kept: r.kept,
        keptWithBody: r.keptWithBody,
        stopped: r.stopped,
        truncatedContent: r.truncatedContent,
      };
    },
  },
  {
    name: 'purge.court_orders',
    description:
      'Remove stored court order PDFs 90 days after the last advocate unlinked the case (order rows stay)',
    schedule: { kind: 'daily', at: '04:20' },
    enabled: true,
    destructive: true,
    run: async (mode) => {
      if (mode === 'report') return countOrdersToPurge();
      return purgeOrders();
    },
  },
  {
    name: 'purge.court_search_cache',
    description: 'Remove court case search results cached more than 7 days ago (fresh for 24 h)',
    schedule: { kind: 'daily', at: '04:25' },
    enabled: true,
    destructive: true,
    run: async (mode) => {
      if (mode === 'report') return countSearchCacheToPurge();
      return purgeSearchCache();
    },
  },
  {
    name: 'purge.contact_submissions',
    description:
      `Website contact form: spam ${RETENTION.contactSpamDays} days after it was sent, the rest after ` +
      `${RETENTION.contactSubmissionsMonths} months`,
    schedule: { kind: 'daily', at: '04:30' },
    enabled: true,
    destructive: true,
    run: async (mode) =>
      mode === 'delete' ? await purgeContactSubmissions() : await countContactToPurge(),
  },
  {
    name: 'court.directory',
    description:
      'Module 17-6b: start the weekly court directory walk (free court-structure endpoints, ≤ 30 requests a minute; courtrooms + judges). Nothing while court data is off',
    schedule: { kind: 'weekly', day: 0, at: '02:00' },
    enabled: true,
    destructive: false,
    run: async () => {
      if (!providerEnabled()) return { skipped: 'provider off' };
      return { startedRun: await startDirectoryRun('job') };
    },
  },
  {
    name: 'court.live_streams',
    description:
      'Module 17-4b: find live-stream links on the Supreme Court / High Court official websites (no eCourtsIndia calls; robots.txt, 1 request / 3 s per site); new links added, a link failing 2 checks in a row → broken',
    schedule: { kind: 'weekly', day: 0, at: '03:00' },
    enabled: true,
    destructive: false,
    run: async () => ({ ...(await runStreamDiscovery()) }),
  },
  {
    name: 'court.cause_list',
    description:
      "Module 17-3: today's cause list for linked cases with a hearing today / tomorrow (one CNR batch per 100 CNRs; nothing while court data is off) → push court room, item, judge",
    schedule: { kind: 'daily', at: '06:30' },
    enabled: true,
    destructive: false,
    run: async () => ({ ...(await runCauseListCheck()) }),
  },
  {
    name: 'courts.sync',
    description:
      'Court structure sync from eCourtsIndia (free endpoints only; COURTS_SYNC_ENABLED, off by default)',
    schedule: { kind: 'weekly', day: 0, at: '04:00' },
    enabled: env.COURTS_SYNC_ENABLED,
    destructive: false,
    run: async () => runCourtSyncJob(),
  },
];

export function purgeMode(): PurgeMode {
  return env.PURGE_MODE;
}

/** The latest scheduled time at or before `now`. */
export function latestSlot(schedule: Schedule, now: Date): Date {
  if (schedule.kind === 'hourly') {
    const slot = new Date(now);
    slot.setUTCMinutes(schedule.minute, 0, 0);
    if (slot > now) slot.setUTCHours(slot.getUTCHours() - 1);
    const every = schedule.everyHours ?? 1;
    // India hour of the slot (IST = UTC + 5:30); step back to an hour divisible by `every`.
    const istHour = (d: Date) => Math.floor((d.getTime() + 5.5 * 3600_000) / 3600_000) % 24;
    while (istHour(slot) % every !== 0) slot.setUTCHours(slot.getUTCHours() - 1);
    return slot;
  }
  const today = istDateOf(now);
  if (schedule.kind === 'weekly') {
    for (let back = 0; back <= 7; back += 1) {
      const day = addCalendarDays(today, -back);
      const slot = istDateTimeToUtc(day, schedule.at);
      if (new Date(`${day}T00:00:00Z`).getUTCDay() === schedule.day && slot <= now) return slot;
    }
  }
  const slot = istDateTimeToUtc(today, schedule.at);
  return slot <= now ? slot : istDateTimeToUtc(addCalendarDays(today, -1), schedule.at);
}

/** Due when it has never run, or last started before the latest slot. */
export function isDue(job: PeriodicJob, now: Date, lastStartedAt: Date | null): boolean {
  if (!job.enabled) return false;
  return lastStartedAt === null || lastStartedAt < latestSlot(job.schedule, now);
}
