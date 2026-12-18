import { env } from '../../config/env.js';
import { logger } from '../logger.js';

/**
 * Payment provider switch (plans/15d-open-requests.md). Only `log` exists: it takes no money and
 * NEVER grants credits. Nothing in the API calls it yet. A real provider is added here as one file,
 * after a lawyer confirms that selling credits is allowed; credits are then added only by the
 * server, once per verified payment (`moveCredits` with op_key `purchase:<id>`).
 */
export interface PaymentProvider {
  readonly name: string;
  /** false → credits are not for sale and packs stay hidden. */
  readonly available: boolean;
}

export const logPaymentProvider: PaymentProvider = { name: 'log', available: false };

const PROVIDERS: Record<string, () => PaymentProvider> = { log: () => logPaymentProvider };

export function paymentProvider(wanted = env.PAYMENTS_PROVIDER ?? 'log'): PaymentProvider {
  const make = PROVIDERS[wanted.toLowerCase()];
  if (!make) {
    logger.warn({ PAYMENTS_PROVIDER: wanted }, 'unknown PAYMENTS_PROVIDER: using log (no sales)');
  }
  return (make ?? PROVIDERS.log!)();
}
