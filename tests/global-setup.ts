import { runMigrations } from '../src/db/migrator.js';
import { TEST_DATABASE_URL } from './test-env.js';

/** Runs once before the whole suite: brings the test database schema up to date. */
export default async function setup(): Promise<void> {
  await runMigrations(TEST_DATABASE_URL);
}
