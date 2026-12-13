/**
 * Environment for the test run. Override the data stores with TEST_DATABASE_URL / TEST_REDIS_URL /
 * TEST_S3_ENDPOINT (e.g. in CI). The test database is created by docker/postgres/20-init-test-db.sql;
 * the test buckets are created by tests/global-setup.ts on the docker-compose `s3` service.
 */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  'postgres://advocatesos:advocatesos@localhost:5433/advocatesos_test';

export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6380/1';

export const TEST_S3 = {
  endpoint: process.env.TEST_S3_ENDPOINT ?? 'http://localhost:9000',
  accessKeyId: 'rustfsadmin',
  secretAccessKey: 'rustfsadmin',
  bucket: 'advo-files-test',
  verificationBucket: 'advo-verification-test',
};

export const testEnv: Record<string, string> = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: TEST_DATABASE_URL,
  REDIS_URL: TEST_REDIS_URL,
  CORS_ORIGINS: 'http://allowed.test',
  JWT_KEY_ID: 'test',
  DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  HMAC_KEY: 'test-hmac-key-0000000000000000000000000000',
  SMS_PRIMARY_PROVIDER: 'log',
  PASSWORD_BREACH_CHECK: 'off',
  EMAIL_PROVIDER: 'log',
  GOOGLE_OAUTH_CLIENT_IDS: 'test-google-client.apps.googleusercontent.com',
  APPLE_SIGNIN_CLIENT_IDS: 'in.advo360.app',
  S3_REGION: 'ap-south-1',
  S3_ENDPOINT: TEST_S3.endpoint,
  S3_FORCE_PATH_STYLE: 'true',
  S3_ACCESS_KEY_ID: TEST_S3.accessKeyId,
  S3_SECRET_ACCESS_KEY: TEST_S3.secretAccessKey,
  S3_BUCKET: TEST_S3.bucket,
  S3_VERIFICATION_BUCKET: TEST_S3.verificationBucket,
};
