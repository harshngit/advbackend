import { env } from '../../config/env.js';
import { logger } from '../logger.js';
import { createRazorpayProvider } from './payments-razorpay.js';

/**
 * Payment provider switch (plans/22-monetisation-recording.md). PAYMENTS_PROVIDER:
 *   none      default; `log` is the old name of it. Takes no money: paid orders → PAYMENTS_NOT_ENABLED
 *   razorpay  Razorpay Orders + Checkout (payments-razorpay.ts); needs the key id + secret
 * Unknown values → none + a warning. Credits are never sold through this.
 */
export interface PaymentProvider {
  readonly name: string;
  /** false → nothing can be paid (100% coupons still work). */
  readonly available: boolean;
  /** Public key id for Razorpay Checkout. */
  readonly keyId?: string;
  createOrder?(o: {
    amountPaise: bigint;
    receipt: string;
    notes: Record<string, string>;
  }): Promise<{ id: string }>;
  refund?(
    paymentId: string,
    amountPaise: bigint,
    notes: Record<string, string>,
  ): Promise<{ id: string }>;
  verifyPayment?(orderId: string, paymentId: string, signature: string): boolean;
  verifyWebhook?(rawBody: Buffer, signature: string): boolean;
}

export const nonePaymentProvider: PaymentProvider = { name: 'none', available: false };

let override: PaymentProvider | null = null;
/** Tests only: a fake Razorpay (no network). null = back to the configured one. */
export function setPaymentProviderForTests(p: PaymentProvider | null): void {
  override = p;
}

export function paymentProvider(wanted = env.PAYMENTS_PROVIDER ?? 'none'): PaymentProvider {
  if (override) return override;
  const name = wanted.trim().toLowerCase();
  if (name === 'none' || name === 'log' || name === '') return nonePaymentProvider;
  if (name === 'razorpay') {
    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
      logger.warn(
        { PAYMENTS_PROVIDER: 'razorpay' },
        'PAYMENTS_PROVIDER=razorpay but RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are missing: payments off',
      );
      return nonePaymentProvider;
    }
    return createRazorpayProvider({
      keyId: env.RAZORPAY_KEY_ID,
      keySecret: env.RAZORPAY_KEY_SECRET,
      webhookSecret: env.RAZORPAY_WEBHOOK_SECRET ?? null,
    });
  }
  logger.warn({ PAYMENTS_PROVIDER: wanted }, 'unknown PAYMENTS_PROVIDER: using none (no sales)');
  return nonePaymentProvider;
}
