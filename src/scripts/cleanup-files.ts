// Must stay the first import: loads the project .env before config/env.ts is evaluated.
import './load-env.js';
import { db } from '../db/kysely.js';
import { logger } from '../lib/logger.js';
import { runFileCleanup } from '../modules/files/files.cleanup.js';

/**
 * Cron entry point for the file cleanup (see modules/files/files.cleanup.ts).
 * Production: `node dist/scripts/cleanup-files.js` (works from any folder, with no env vars:
 * the project .env is loaded by ./load-env.js). Local: `npm run files:cleanup`.
 *
 * Exit code 0 = everything cleaned; 1 = the run failed, or some files could not be removed
 * (details in the log), so cron mail / monitoring notices.
 */
runFileCleanup()
  .then((report) => {
    logger.info(report, 'file cleanup done');
    if (report.stalePending.failed > 0 || report.softDeleted.failed > 0) process.exitCode = 1;
  })
  .catch((err: unknown) => {
    logger.error({ err }, 'file cleanup failed');
    process.exitCode = 1;
  })
  .finally(() => db.destroy());
