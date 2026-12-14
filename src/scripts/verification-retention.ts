// Must stay the first import: loads the project .env before config/env.ts is evaluated.
import './load-env.js';
import { db } from '../db/kysely.js';
import { logger } from '../lib/logger.js';
import { runVerificationRetention } from '../modules/enrolment/enrolment.retention.js';

/**
 * Cron entry point for the verification document retention (see
 * modules/enrolment/enrolment.retention.ts). Production:
 * `node dist/scripts/verification-retention.js`. Local: `npm run verification:retention`.
 * Exit code 1 = the run failed (details in the log).
 */
runVerificationRetention()
  .then((report) => logger.info(report, 'verification retention done'))
  .catch((err: unknown) => {
    logger.error({ err }, 'verification retention failed');
    process.exitCode = 1;
  })
  .finally(() => db.destroy());
