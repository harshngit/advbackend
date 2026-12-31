import dotenv from 'dotenv';
import { z } from 'zod';

// Tests set their environment explicitly (vitest.config.mts) and must not pick up a developer's .env.
if (process.env.NODE_ENV !== 'test') {
  dotenv.config({ quiet: true });
}

/** Treat empty strings from .env files (`FOO=`) as "not set". */
const optionalString = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().trim().optional(),
);

const booleanString = z
  .enum(['true', 'false', '1', '0'])
  .default('false')
  .transform((v) => v === 'true' || v === '1');

const positiveInt = (fallback: number) => z.coerce.number().int().positive().default(fallback);

const secret = z.string().min(32, 'must be at least 32 characters');

/** Comma-separated list → string[] (empty entries dropped). */
const csv = z
  .string()
  .default('')
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

/** 32 random bytes, base64-encoded (`openssl rand -base64 32`). */
const aes256Key = z
  .string()
  .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64-encoded');

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    // Include stack traces / internal error messages in API error responses. Debugging only;
    // never enable on a server reachable from the internet. Errors are always logged in full.
    EXPOSE_ERROR_DETAILS: booleanString,
    // Number of reverse-proxy hops in front of the API (nginx = 1). Needed for correct client IPs.
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),
    // Browser origins allowed by CORS (admin console, public verify/share pages).
    CORS_ORIGINS: csv,
    // Website (landing page) origins allowed for POST /v1/public/contact and GET /v1/public/legal*,
    // e.g. https://advo360.in,https://www.advo360.in. Those routes allow only these browser origins.
    CONTACT_ALLOWED_ORIGINS: csv,
    // Base for QR verify links and SOS share links, e.g. https://advo360.in/v/<qrToken>.
    PUBLIC_BASE_URL: z.string().url().default('https://advo360.in'),
    // Base of the Digital ID QR link: {PUBLIC_VERIFY_BASE_URL}/v/{qrToken}. Only the token is stored,
    // so this can change until IDs are printed. Set the final domain before the first real approval.
    PUBLIC_VERIFY_BASE_URL: z
      .string()
      .url()
      .default('https://api.advsos360.com')
      .transform((u) => u.replace(/\/+$/, '')),
    // Admin API: comma-separated IPs / CIDRs (IPv4 or IPv6). Empty = any IP (a warning is logged).
    ADMIN_IP_ALLOWLIST: csv,

    DATABASE_URL: z.string().url(),
    DB_POOL_MAX: positiveInt(10),
    REDIS_URL: z.string().url(),

    // Access tokens: EdDSA (Ed25519) JWTs, 15 min, published via JWKS. In development a key is
    // generated at boot when no path is set.
    JWT_PRIVATE_KEY_PATH: optionalString,
    JWT_KEY_ID: z.string().default('dev'),
    JWT_ISSUER: z.string().default('https://api.advo360.in'),

    // Column-level encryption (trusted-contact phones, case notes) and encryption of stored
    // verification documents. Back it up separately: losing it loses that data for good.
    DATA_ENCRYPTION_KEY: aes256Key,
    // Keyed hashes: OTP codes, phone hashes for dedupe/linking.
    HMAC_KEY: secret,

    // Auth rate limits (spec §12). Indian mobile carriers use CGNAT, so per-IP limits are shared
    // by many users; per-email limits do most of the work.
    AUTH_IP_LIMIT_PER_MIN: positiveInt(10),
    // Breached-password check: `hibp` queries the Have I Been Pwned range API (k-anonymity).
    PASSWORD_BREACH_CHECK: z.enum(['hibp', 'off']).default('hibp'),

    // Notifications (Module 9): PUSH ONLY for now. Every provider value is read leniently: an
    // unknown or removed value (e.g. EMAIL_PROVIDER=postmark) never stops the server; it is logged
    // as a warning and the `log` provider is used (src/lib/providers/index.ts).
    // Push: `fcm` (Firebase Cloud Messaging, HTTP v1) or `log` (default: recorded, not sent).
    PUSH_PROVIDER: optionalString,
    FCM_PROJECT_ID: optionalString,
    FCM_SERVICE_ACCOUNT_PATH: optionalString, // service-account JSON on the server (chmod 600)
    // Emergency SOS (Module 11). Roles allowed to raise an SOS, comma list (client, advocate).
    // Unknown values are ignored; empty → client.
    SOS_RAISE_ROLES: optionalString,
    // Video call provider for SOS calls: `none` (default: call control only, videoAvailable false).
    // `livekit` = self-hosted LiveKit (src/lib/providers/video-livekit.ts).
    VIDEO_PROVIDER: optionalString,
    // Self-hosted LiveKit (VIDEO_PROVIDER=livekit; plans/11v-sos-video.md). All three are needed,
    // else video stays off with a startup warning. The URL is the wss:// address the apps use.
    LIVEKIT_URL: optionalString,
    LIVEKIT_API_KEY: optionalString,
    LIVEKIT_API_SECRET: optionalString,
    // Plan payments (Module 22): `none` (default; `log` = none) or `razorpay`. Unknown → none + a
    // warning. razorpay needs RAZORPAY_KEY_ID + RAZORPAY_KEY_SECRET (else none + an error log);
    // RAZORPAY_WEBHOOK_SECRET signs POST /v1/webhooks/razorpay (missing → every webhook 401).
    PAYMENTS_PROVIDER: optionalString,
    RAZORPAY_KEY_ID: optionalString,
    RAZORPAY_KEY_SECRET: optionalString,
    RAZORPAY_WEBHOOK_SECRET: optionalString,
    // SMS and email are not built yet. Any value set here is ignored with a startup warning.
    SMS_PROVIDER: optionalString,
    SMS_PRIMARY_PROVIDER: optionalString,
    EMAIL_PROVIDER: optionalString,

    // Realtime gateway (Socket.IO at /v1/realtime on the same port). false = not attached.
    REALTIME_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('true')
      .transform((v) => v === 'true' || v === '1'),

    // Background jobs (src/jobs/runner.ts): reminders, push retries, purges. `report` = destructive
    // jobs only record what they WOULD delete; `delete` (or `apply`) deletes. Anything else is
    // `report`. Switch to `delete` before launch (account deletion must really happen).
    JOBS_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('true')
      .transform((v) => v === 'true' || v === '1'),
    // Module 18b/18c network feed: off (default; every feed / follow / connection route 404),
    // test (only test accounts), on (everyone). Anything else = off, with a warning.
    FEED_MODE: z
      .string()
      .optional()
      .transform((v): 'off' | 'test' | 'on' => {
        const mode = v?.trim().toLowerCase() ?? '';
        if (mode === 'test' || mode === 'on' || mode === 'off') return mode;
        if (mode !== '') {
          process.emitWarning(`FEED_MODE "${v}" is not off | test | on: the feed stays off.`);
        }
        return 'off';
      }),
    // Module 18d: NEW feed video uploads are refused (503 STORAGE_TEMPORARILY_UNAVAILABLE) while the
    // storage disk has less free space than this (GB). Other uploads keep LOCAL_STORAGE_MIN_FREE_GB.
    FEED_VIDEO_MIN_FREE_DISK_GB: z.coerce.number().min(0).default(30),
    // Module 20c legal news import (plans/20c-legal-news.md): none (default) | newsdata | gnews.
    // Anything else = none, with a warning. Keys are never logged.
    LEGAL_NEWS_PROVIDER: z
      .string()
      .optional()
      .transform((v): 'none' | 'newsdata' | 'gnews' => {
        const p = v?.trim().toLowerCase() ?? '';
        if (p === 'newsdata' || p === 'none' || p === 'gnews') return p;
        if (p !== '') {
          process.emitWarning(
            `LEGAL_NEWS_PROVIDER "${v}" is not none | newsdata | gnews: news import is off.`,
          );
        }
        return 'none';
      }),
    NEWSDATA_API_KEY: optionalString,
    // GNews: the key is read from this file (one line), e.g. /root/advbackend-keys/gnews.txt.
    GNEWS_API_KEY_FILE: optionalString,
    // Requests per UTC day (GNews resets at 00:00 UTC). Each search = 1 request.
    GNEWS_DAILY_REQUEST_CAP: z.coerce.number().int().min(0).default(200),
    // true → GET /v1/legal-news/:id returns the stored article text; false hides every body at once.
    LEGAL_NEWS_SHOW_FULL_CONTENT: z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((v) => v === 'true' || v === '1'),
    // true (default) → imported news is published at once; false → pending until a moderator approves.
    LEGAL_NEWS_AUTO_PUBLISH: z
      .enum(['true', 'false', '1', '0'])
      .default('true')
      .transform((v) => v === 'true' || v === '1'),
    // false → imported news is shown without its image link (imageUrl: null).
    LEGAL_NEWS_SHOW_IMAGES: z
      .enum(['true', 'false', '1', '0'])
      .default('true')
      .transform((v) => v === 'true' || v === '1'),
    // Hard cap on news API credits per India day (every call counts). Never more than 190.
    LEGAL_NEWS_DAILY_CREDIT_CAP: z.coerce
      .number()
      .int()
      .min(0)
      .default(150)
      .transform((v) => {
        if (v > 190) {
          process.emitWarning(`LEGAL_NEWS_DAILY_CREDIT_CAP ${v} is above 190: using 190.`);
          return 190;
        }
        return v;
      }),
    PURGE_MODE: z
      .string()
      .optional()
      .transform((v): 'delete' | 'report' =>
        ['delete', 'apply'].includes(v?.trim().toLowerCase() ?? '') ? 'delete' : 'report',
      ),

    // File storage on the server's disk. Missing settings never stop the app: file routes answer
    // 503 STORAGE_UNAVAILABLE, avatarUrl is null and /health shows storage "not_configured".
    LOCAL_STORAGE_DIR: optionalString, // e.g. /var/advo360/files
    LOCAL_STORAGE_MIN_FREE_GB: z.coerce.number().min(0).default(5), // uploads refused below this
    FILE_URL_SECRET: optionalString, // signs upload/download links; at least 32 characters
    API_BASE_URL: optionalString, // public API origin for file links, e.g. https://api.advsos360.com
    // Link lifetimes (seconds): upload, download, avatar (avatar expiry is rounded to the hour).
    FILE_UPLOAD_URL_TTL_SEC: positiveInt(600),
    FILE_DOWNLOAD_URL_TTL_SEC: positiveInt(300),
    FILE_AVATAR_URL_TTL_SEC: positiveInt(3600),

    // Social sign-in: accepted `aud` values. Apple sign-in is currently disabled.
    GOOGLE_OAUTH_CLIENT_IDS: csv,
    APPLE_SIGNIN_CLIENT_IDS: csv,

    GOOGLE_MAPS_API_KEY: optionalString,

    // Billing: App Store Server API and Google Play Developer API.
    APPLE_IAP_ISSUER_ID: optionalString,
    APPLE_IAP_KEY_ID: optionalString,
    APPLE_IAP_PRIVATE_KEY_PATH: optionalString,
    APPLE_BUNDLE_ID: optionalString,
    APPLE_APP_APPLE_ID: optionalString,
    GOOGLE_PLAY_PACKAGE_NAME: optionalString,
    GOOGLE_PLAY_SERVICE_ACCOUNT_PATH: optionalString,

    // Court-structure sync (src/modules/courts/sync). The eCourtsIndia token is read from this file
    // (outside the repo, chmod 600); unset = no API source. Only the free court-structure
    // endpoints are ever called. The weekly job runs only when COURTS_SYNC_ENABLED=true.
    ECOURTSINDIA_API_KEY_FILE: optionalString,
    COURTS_SYNC_ENABLED: booleanString,
    COURTS_SYNC_CACHE_DIR: z.string().default('plans/data/ecourts-raw'),

    // Module 17 court data (plans/17-court-data.md). none (default) | log (fake data, no calls) |
    // ecourtsindia (PAID API, token from ECOURTSINDIA_API_KEY_FILE). Anything else = none.
    COURT_DATA_PROVIDER: z
      .string()
      .optional()
      .transform((v): 'none' | 'log' | 'ecourtsindia' => {
        const p = v?.trim().toLowerCase() ?? '';
        if (p === 'none' || p === 'log' || p === 'ecourtsindia') return p;
        if (p !== '') {
          process.emitWarning(
            `COURT_DATA_PROVIDER "${v}" is not none | log | ecourtsindia: court data is off.`,
          );
        }
        return 'none';
      }),
    COURT_DATA_PRICE_TIER: z
      .string()
      .optional()
      .transform((v): 'payg' | 'subscription' =>
        v?.trim().toLowerCase() === 'subscription' ? 'subscription' : 'payg',
      ),
    // Defaults; a super admin can override them in the DB (court_data_settings).
    COURT_DATA_DAILY_BUDGET_PAISE: z.coerce.number().int().min(0).default(10000),
    COURT_DATA_JOB_SHARE_PCT: z.coerce.number().int().min(0).max(100).default(60),
    COURT_REFRESH_COOLDOWN_HOURS: z.coerce.number().int().min(1).max(168).default(6),
    ORDER_PDF_SOURCE: z
      .string()
      .optional()
      .transform((v): 'order-md' | 'order' =>
        v?.trim().toLowerCase() === 'order' ? 'order' : 'order-md',
      ),
    COURT_ORDER_AI: z
      .string()
      .optional()
      .transform((v) => ['on', 'true', '1'].includes(v?.trim().toLowerCase() ?? '')),
    COURT_FIR_PDF: z
      .string()
      .optional()
      .transform((v) => ['on', 'true', '1'].includes(v?.trim().toLowerCase() ?? '')),

    // SOS rules (spec §7.1).
    SOS_COUNTDOWN_DEFAULT_SEC: positiveInt(5),
    /** Search rings in km, smallest first (1 to 7 km). */
    SOS_RINGS_KM: z
      .string()
      .default('1,2,3,4,5,6,7')
      .transform((v) => v.split(',').map((s) => Number(s.trim())))
      .refine(
        (rings) =>
          rings.length > 0 &&
          rings.every(
            (r, i) => Number.isInteger(r) && r >= 1 && r <= 7 && (i === 0 || r > rings[i - 1]!),
          ),
        'Use whole km from 1 to 7, smallest first, e.g. 1,2,3,4,5,6,7',
      ),
    /** No acceptance for this long in a ring → the next ring (15 to 20 s). */
    SOS_RING_STEP_SECONDS: z.coerce.number().int().min(15).max(20).default(15),
    // SOS audio note: no time limit, at most this many MB (upload purpose sos_audio only).
    SOS_AUDIO_MAX_MB: z.coerce.number().int().min(1).max(100).default(25),
    // SOS video (sos_video): no time limit, at most this many MB (Nginx allows 110m).
    SOS_VIDEO_MAX_MB: z.coerce.number().int().min(1).max(105).default(100),
    // New SOS videos are refused (507) while the storage disk has less than this free.
    SOS_VIDEO_MIN_FREE_DISK_GB: z.coerce.number().min(0).default(5),
    SOS_WIDEN_AFTER_SEC_A: positiveInt(90),
    SOS_WIDEN_AFTER_SEC_B: positiveInt(180),
    SOS_MIN_ADVOCATES_PER_BAND: positiveInt(3),
    SOS_TARGET_ACCEPTS: positiveInt(2),
    SOS_REACH_RADIUS_M: positiveInt(150),
    SOS_AUTO_CLOSE_HOURS: positiveInt(6),
    SOS_MAX_PER_24H: positiveInt(3),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.NODE_ENV !== 'production') return;

    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });

    // Integrations are optional in development/test (stubbed or logged) but mandatory in production
    // (except notification providers, see below).
    const requiredInProduction = [
      'JWT_PRIVATE_KEY_PATH',
      'GOOGLE_MAPS_API_KEY',
      'APPLE_IAP_ISSUER_ID',
      'APPLE_IAP_KEY_ID',
      'APPLE_IAP_PRIVATE_KEY_PATH',
      'APPLE_BUNDLE_ID',
      'APPLE_APP_APPLE_ID',
      'GOOGLE_PLAY_PACKAGE_NAME',
      'GOOGLE_PLAY_SERVICE_ACCOUNT_PATH',
    ] as const;
    for (const key of requiredInProduction) {
      if (!cfg[key]) issue(key, 'required in production');
    }

    if (cfg.GOOGLE_OAUTH_CLIENT_IDS.length === 0)
      issue('GOOGLE_OAUTH_CLIENT_IDS', 'required in production');
    // Apple sign-in is disabled for now; restore this check when it is re-enabled.
    // if (cfg.APPLE_SIGNIN_CLIENT_IDS.length === 0)
    //   issue('APPLE_SIGNIN_CLIENT_IDS', 'required in production');

    // Push / SMS / email keys are never required: missing ones mean the `log` provider plus a
    // startup warning (plans/09-notifications.md principle: the app works with no keys set).

    if (cfg.HMAC_KEY.includes('change-me')) {
      issue('HMAC_KEY', 'placeholder secret is not allowed in production');
    }
    if (cfg.PASSWORD_BREACH_CHECK === 'off') {
      issue('PASSWORD_BREACH_CHECK', 'must be enabled in production');
    }
  });

export type Env = z.infer<typeof schema>;

function loadEnv(): Env {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map(
      (i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`,
    );
    throw new Error(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  return Object.freeze(parsed.data);
}

export const env = loadEnv();

export const isProduction = env.NODE_ENV === 'production';
export const isDevelopment = env.NODE_ENV === 'development';
export const isTest = env.NODE_ENV === 'test';

/** App-wide default timezone for reminders, digests and calendar logic. Storage is always UTC. */
export const APP_TIMEZONE = 'Asia/Kolkata';
