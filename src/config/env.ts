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

    // SMS (DLT-registered). `log` prints messages instead of sending (development only).
    // A second provider (Gupshup) is added with the notifications module.
    SMS_PRIMARY_PROVIDER: z.enum(['msg91', 'log']).default('log'),
    MSG91_AUTH_KEY: optionalString,
    MSG91_SENDER_ID: optionalString,
    MSG91_TEMPLATE_OTP: optionalString, // Flow template id; template variable `otp`

    // Email (transactional). `log` prints instead of sending (development only).
    EMAIL_PROVIDER: z.enum(['postmark', 'log']).default('log'),
    EMAIL_FROM: z.string().default('Advo360 <no-reply@advo360.in>'),
    POSTMARK_SERVER_TOKEN: optionalString,

    // Push: FCM HTTP v1 for Android and iOS (APNs settings passed through by FCM).
    FCM_PROJECT_ID: optionalString,
    FCM_SERVICE_ACCOUNT_PATH: optionalString,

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

    // SOS rules (spec §7.1).
    SOS_COUNTDOWN_DEFAULT_SEC: positiveInt(5),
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

    // Integrations are optional in development/test (stubbed or logged) but mandatory in production.
    const requiredInProduction = [
      'JWT_PRIVATE_KEY_PATH',
      'FCM_PROJECT_ID',
      'FCM_SERVICE_ACCOUNT_PATH',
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

    if (cfg.SMS_PRIMARY_PROVIDER === 'log')
      issue('SMS_PRIMARY_PROVIDER', 'log is not allowed in production');
    if (cfg.EMAIL_PROVIDER === 'log') issue('EMAIL_PROVIDER', 'log is not allowed in production');

    if (cfg.SMS_PRIMARY_PROVIDER === 'msg91') {
      for (const key of ['MSG91_AUTH_KEY', 'MSG91_SENDER_ID', 'MSG91_TEMPLATE_OTP'] as const) {
        if (!cfg[key]) issue(key, 'required when SMS_PRIMARY_PROVIDER=msg91');
      }
    }
    if (cfg.EMAIL_PROVIDER === 'postmark' && !cfg.POSTMARK_SERVER_TOKEN) {
      issue('POSTMARK_SERVER_TOKEN', 'required when EMAIL_PROVIDER=postmark');
    }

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
