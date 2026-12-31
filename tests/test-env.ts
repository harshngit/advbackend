import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Environment for the test run. Override the data stores with TEST_DATABASE_URL / TEST_REDIS_URL
 * (e.g. in CI). The test database is created by docker/postgres/20-init-test-db.sql.
 */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  'postgres://advocatesos:advocatesos@localhost:5433/advocatesos_test';

export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6380/1';

/** File storage root for tests (emptied by tests/global-setup.ts). */
export const TEST_STORAGE_DIR = join(tmpdir(), 'advo-test-storage');

export const testEnv: Record<string, string> = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: TEST_DATABASE_URL,
  REDIS_URL: TEST_REDIS_URL,
  CORS_ORIGINS: 'http://allowed.test',
  CONTACT_ALLOWED_ORIGINS: 'https://site.test',
  // Older SOS tests place advocates 1–1.5 km away; the 1 → 7 km rings are tested with setSosRingsForTests.
  SOS_RINGS_KM: '2,5,7',
  JWT_KEY_ID: 'test',
  DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  HMAC_KEY: 'test-hmac-key-0000000000000000000000000000',
  SMS_PRIMARY_PROVIDER: 'log',
  PASSWORD_BREACH_CHECK: 'off',
  EMAIL_PROVIDER: 'log',
  GOOGLE_OAUTH_CLIENT_IDS: 'test-google-client.apps.googleusercontent.com',
  APPLE_SIGNIN_CLIENT_IDS: 'in.advo360.app',
  LOCAL_STORAGE_DIR: TEST_STORAGE_DIR,
  FILE_URL_SECRET: 'test-file-url-secret-0000000000000000000000',
  API_BASE_URL: 'http://api.test',
  LOCAL_STORAGE_MIN_FREE_GB: '0',
};
