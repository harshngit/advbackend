import { env } from '../../config/env.js';
import { courtFlags } from './flags.js';
import type { OrderPdfSource } from '../../config/court-data-prices.js';
import { db } from '../../db/kysely.js';
import type { Executor } from '../auth/auth.repo.js';

/**
 * Court data settings: .env values are the defaults, a super admin can override them in the DB
 * (court_data_settings, one row; NULL = default). Read on every use (one tiny row), so a change
 * applies at once without a deploy.
 */
export interface CourtSettings {
  dailyBudgetPaise: number;
  jobSharePct: number;
  refreshCooldownHours: number;
  snapshotFreshHours: number;
  /** Hearing today or tomorrow → sync every N days (1 = daily). */
  syncHearingSoonDays: number;
  /** Hearing within 7 days → every N days. */
  syncWeekDays: number;
  /** Otherwise → every N days (weekly). */
  syncDefaultDays: number;
  /** Disposed → every N days … */
  syncDisposedDays: number;
  /** … for this many months after disposal, then never. */
  disposedSyncMonths: number;
  /** 17-2: certified PDF from order-md (pdfBase64, default) or /order/ (not used yet). */
  orderPdfSource: OrderPdfSource;
}

export const SETTING_DEFAULTS = {
  snapshotFreshHours: 24,
  syncHearingSoonDays: 1,
  syncWeekDays: 2,
  syncDefaultDays: 7,
  syncDisposedDays: 30,
  disposedSyncMonths: 3,
} as const;

export async function courtSettings(ex: Executor = db): Promise<CourtSettings> {
  const r = await ex
    .selectFrom('court_data_settings')
    .selectAll()
    .where('id', '=', 1)
    .executeTakeFirst();
  const pick = <T>(v: T | null | undefined, d: T): T => (v === null || v === undefined ? d : v);
  return {
    dailyBudgetPaise:
      r?.daily_budget_paise == null
        ? env.COURT_DATA_DAILY_BUDGET_PAISE
        : Number(r.daily_budget_paise),
    jobSharePct: pick(r?.job_share_pct, env.COURT_DATA_JOB_SHARE_PCT),
    refreshCooldownHours: pick(r?.refresh_cooldown_hours, env.COURT_REFRESH_COOLDOWN_HOURS),
    snapshotFreshHours: pick(r?.snapshot_fresh_hours, SETTING_DEFAULTS.snapshotFreshHours),
    syncHearingSoonDays: pick(r?.sync_hearing_soon_days, SETTING_DEFAULTS.syncHearingSoonDays),
    syncWeekDays: pick(r?.sync_week_days, SETTING_DEFAULTS.syncWeekDays),
    syncDefaultDays: pick(r?.sync_default_days, SETTING_DEFAULTS.syncDefaultDays),
    syncDisposedDays: pick(r?.sync_disposed_days, SETTING_DEFAULTS.syncDisposedDays),
    disposedSyncMonths: pick(r?.disposed_sync_months, SETTING_DEFAULTS.disposedSyncMonths),
    orderPdfSource: (r?.order_pdf_source as OrderPdfSource | null) ?? env.ORDER_PDF_SOURCE,
  };
}

/** Settings as stored (null = default) + the effective values, for the admin screen. */
export async function settingsView() {
  const r = await db
    .selectFrom('court_data_settings')
    .selectAll()
    .where('id', '=', 1)
    .executeTakeFirst();
  const effective = await courtSettings();
  return {
    effective,
    overrides: {
      dailyBudgetPaise: r?.daily_budget_paise == null ? null : Number(r.daily_budget_paise),
      jobSharePct: r?.job_share_pct ?? null,
      refreshCooldownHours: r?.refresh_cooldown_hours ?? null,
      snapshotFreshHours: r?.snapshot_fresh_hours ?? null,
      syncHearingSoonDays: r?.sync_hearing_soon_days ?? null,
      syncWeekDays: r?.sync_week_days ?? null,
      syncDefaultDays: r?.sync_default_days ?? null,
      syncDisposedDays: r?.sync_disposed_days ?? null,
      disposedSyncMonths: r?.disposed_sync_months ?? null,
      orderPdfSource: (r?.order_pdf_source as OrderPdfSource | null) ?? null,
    },
    envDefaults: {
      dailyBudgetPaise: env.COURT_DATA_DAILY_BUDGET_PAISE,
      jobSharePct: env.COURT_DATA_JOB_SHARE_PCT,
      refreshCooldownHours: env.COURT_REFRESH_COOLDOWN_HOURS,
      ...SETTING_DEFAULTS,
      orderPdfSource: env.ORDER_PDF_SOURCE,
    },
    priceTier: env.COURT_DATA_PRICE_TIER,
    provider: env.COURT_DATA_PROVIDER,
    flags: { orderAi: courtFlags.orderAi(), firPdf: courtFlags.firPdf() },
    updatedAt: r?.updated_at ? new Date(r.updated_at).toISOString() : null,
  };
}

export type SettingsPatch = { [K in keyof CourtSettings]?: CourtSettings[K] | null };

const COLUMNS: Record<keyof CourtSettings, string> = {
  dailyBudgetPaise: 'daily_budget_paise',
  jobSharePct: 'job_share_pct',
  refreshCooldownHours: 'refresh_cooldown_hours',
  snapshotFreshHours: 'snapshot_fresh_hours',
  syncHearingSoonDays: 'sync_hearing_soon_days',
  syncWeekDays: 'sync_week_days',
  syncDefaultDays: 'sync_default_days',
  syncDisposedDays: 'sync_disposed_days',
  disposedSyncMonths: 'disposed_sync_months',
  orderPdfSource: 'order_pdf_source',
};

export async function updateSettings(
  ex: Executor,
  patch: SettingsPatch,
  adminId: string,
): Promise<void> {
  const set: Record<string, unknown> = { updated_by: adminId, updated_at: new Date() };
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) set[COLUMNS[k as keyof CourtSettings]] = v;
  }
  await ex
    .insertInto('court_data_settings')
    .values({ id: 1 })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
  await ex
    .updateTable('court_data_settings')
    .set(set as never)
    .where('id', '=', 1)
    .execute();
}
