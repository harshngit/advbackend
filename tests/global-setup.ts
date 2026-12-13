import type { TestProject } from 'vitest/node';
import { runMigrations } from '../src/db/migrator.js';
import { createLocalBuckets } from '../src/lib/s3-admin.js';
import { TEST_DATABASE_URL, TEST_S3 } from './test-env.js';

declare module 'vitest' {
  export interface ProvidedContext {
    /** The local S3 server (docker-compose `s3`) is reachable and the test buckets exist. */
    s3Available: boolean;
  }
}

/**
 * Runs once before the whole suite: brings the test database schema up to date and creates the
 * test buckets. Without the S3 server, tests that need real uploads are skipped (with a warning).
 */
export default async function setup(project: TestProject): Promise<void> {
  await runMigrations(TEST_DATABASE_URL);

  let s3Available = false;
  try {
    await createLocalBuckets(TEST_S3, [TEST_S3.bucket, TEST_S3.verificationBucket]);
    s3Available = true;
  } catch (err) {
    // eslint-disable-next-line no-console -- shown once in the test output
    console.warn(
      `[tests] S3 server not reachable at ${TEST_S3.endpoint} (${(err as Error).message}); ` +
        'upload tests will be skipped. Start it with: docker compose up -d s3',
    );
  }
  project.provide('s3Available', s3Available);
}
