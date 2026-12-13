import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

/**
 * Loads the project-root .env for standalone scripts (cron has no env vars and may start in any
 * folder). Resolved from this file's location: src/scripts/ (tsx) and dist/scripts/ (built) are
 * both two levels below the root. Variables already set in the environment win, as on the server.
 *
 * Import it FIRST in a script, before anything that reads config/env.ts: ES modules run their
 * imports in order, so the variables are in place when env.ts validates them.
 */
export const PROJECT_ENV_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../.env');

dotenv.config({ path: PROJECT_ENV_PATH, quiet: true });
