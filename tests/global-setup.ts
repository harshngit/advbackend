import { mkdir, rm } from 'node:fs/promises';
import { runMigrations } from '../src/db/migrator.js';
import { TEST_DATABASE_URL, TEST_STORAGE_DIR } from './test-env.js';

/** Runs once before the whole suite: test database schema up to date, empty file storage folder. */
export default async function setup(): Promise<void> {
  await runMigrations(TEST_DATABASE_URL);
  await rm(TEST_STORAGE_DIR, { recursive: true, force: true });
  await mkdir(TEST_STORAGE_DIR, { recursive: true });
}
