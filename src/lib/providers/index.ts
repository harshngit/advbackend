import { readFileSync } from 'node:fs';
import { env } from '../../config/env.js';
import { logger } from '../logger.js';
import { createFcmProvider, parseServiceAccount } from './push-fcm.js';
import { logPushProvider } from './push-log.js';
import type { PushProvider } from './types.js';

/**
 * Picks the providers from env, once, leniently (plans/09-notifications.md §4):
 *   PUSH_PROVIDER=fcm + FCM_PROJECT_ID + a readable FCM_SERVICE_ACCOUNT_PATH → fcm;
 *   anything else → log, with a warning. Never throws: a bad value never stops the server.
 *   SMS_PROVIDER / SMS_PRIMARY_PROVIDER / EMAIL_PROVIDER: not built; a value other than `log` is
 *   ignored with a warning (e.g. an old EMAIL_PROVIDER=postmark).
 */
export interface ProviderEnv {
  PUSH_PROVIDER?: string;
  FCM_PROJECT_ID?: string;
  FCM_SERVICE_ACCOUNT_PATH?: string;
  SMS_PROVIDER?: string;
  SMS_PRIMARY_PROVIDER?: string;
  EMAIL_PROVIDER?: string;
}

export interface ResolvedProviders {
  push: PushProvider;
  warnings: string[];
}

export function resolveProviders(
  cfg: ProviderEnv,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): ResolvedProviders {
  const warnings: string[] = [];
  let push: PushProvider = logPushProvider;

  const wanted = (cfg.PUSH_PROVIDER ?? 'log').trim().toLowerCase();
  if (wanted === 'fcm') {
    if (!cfg.FCM_PROJECT_ID || !cfg.FCM_SERVICE_ACCOUNT_PATH) {
      warnings.push(
        'PUSH_PROVIDER=fcm but FCM_PROJECT_ID / FCM_SERVICE_ACCOUNT_PATH is missing: using the log push provider (pushes are recorded, not sent)',
      );
    } else {
      try {
        const serviceAccount = parseServiceAccount(readFile(cfg.FCM_SERVICE_ACCOUNT_PATH));
        push = createFcmProvider({ projectId: cfg.FCM_PROJECT_ID, serviceAccount });
      } catch (err) {
        warnings.push(
          `PUSH_PROVIDER=fcm but the service account file can't be used (${(err as Error).message.slice(0, 120)}): using the log push provider`,
        );
      }
    }
  } else if (wanted !== 'log') {
    warnings.push(`PUSH_PROVIDER=${wanted} is not a known provider (fcm | log): using log`);
  }
  if (push.name === 'log' && wanted === 'log') {
    warnings.push('push provider is log: pushes are recorded, not sent (set PUSH_PROVIDER=fcm)');
  }

  for (const key of ['SMS_PROVIDER', 'SMS_PRIMARY_PROVIDER', 'EMAIL_PROVIDER'] as const) {
    const value = cfg[key]?.trim();
    if (value && value.toLowerCase() !== 'log') {
      warnings.push(`${key}=${value} is ignored: SMS and email delivery are not built yet`);
    }
  }
  return { push, warnings };
}

let resolved: ResolvedProviders | null = null;
let overridePush: PushProvider | null = null;

function current(): ResolvedProviders {
  resolved ??= resolveProviders(env);
  return resolved;
}

export function pushProvider(): PushProvider {
  return overridePush ?? current().push;
}

/** Called once at startup: one warning line per provider still on `log` or misconfigured. */
export function logProviderWarnings(): void {
  for (const warning of current().warnings) logger.warn(`notifications: ${warning}`);
}

/** /health: which push provider is in use (no keys or paths). */
export function providerHealth(): { push: { provider: 'log' | 'fcm'; warning?: string } } {
  const p = pushProvider();
  return {
    push:
      p.name === 'log'
        ? { provider: 'log', warning: 'pushes are recorded, not sent (no Firebase keys)' }
        : { provider: p.name },
  };
}

/** Tests only: replace the push provider (null restores the configured one). */
export function setPushProviderForTests(provider: PushProvider | null): void {
  overridePush = provider;
}
