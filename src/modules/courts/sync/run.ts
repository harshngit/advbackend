import { env } from '../../../config/env.js';
import { createEcourtsClient, readTokenFile } from './ecourtsindia.client.js';
import { createEcourtsProvider } from './provider.js';
import { runCourtSync } from './sync.js';

/** The eCourtsIndia provider: live (token file) or cache only. Throws when no token file is set. */
export function courtSyncProvider(options: { fromCache: boolean }) {
  if (options.fromCache) {
    return createEcourtsProvider({ client: null, cacheDir: env.COURTS_SYNC_CACHE_DIR });
  }
  if (!env.ECOURTSINDIA_API_KEY_FILE) {
    throw new Error('ECOURTSINDIA_API_KEY_FILE is not set: no court-structure source.');
  }
  const client = createEcourtsClient({ token: readTokenFile(env.ECOURTSINDIA_API_KEY_FILE) });
  return createEcourtsProvider({ client, cacheDir: env.COURTS_SYNC_CACHE_DIR });
}

/** Weekly job `courts.sync` (only when COURTS_SYNC_ENABLED=true): applies the sync. */
export async function runCourtSyncJob(): Promise<Record<string, unknown>> {
  if (!env.ECOURTSINDIA_API_KEY_FILE) return { skipped: 'ECOURTSINDIA_API_KEY_FILE not set' };
  const provider = courtSyncProvider({ fromCache: false });
  const report = await runCourtSync({ provider, apply: true });
  provider.finish();
  return {
    totals: report.totals,
    failedStates: report.states.filter((s) => s.error).map((s) => s.state),
  };
}
