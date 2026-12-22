import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../errors.js';
import { logger } from '../logger.js';

/**
 * Razorpay (plans/22-monetisation-recording.md §3). Orders API + refunds over HTTPS with Basic auth.
 * No SDK and no card data: the app pays inside Razorpay Checkout. Never log keys, signatures or
 * payloads; ids only masked.
 */
export interface RazorpayConfig {
  keyId: string;
  keySecret: string;
  webhookSecret: string | null;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

const TIMEOUT_MS = 10_000;

const providerError = () =>
  new AppError(
    502,
    'PAYMENT_PROVIDER_ERROR',
    'The payment service did not answer. Please try again.',
  );

/** hex HMAC-SHA256, compared in constant time. */
function signatureMatches(secret: string, payload: string | Buffer, signature: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(payload).digest();
  const given = Buffer.from(signature, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Checkout signature: HMAC(order_id + "|" + payment_id, key secret). */
export const paymentSignatureOk = (
  keySecret: string,
  orderId: string,
  paymentId: string,
  signature: string,
) => signatureMatches(keySecret, `${orderId}|${paymentId}`, signature);

/** Webhook signature (X-Razorpay-Signature): HMAC(raw body, webhook secret). */
export const webhookSignatureOk = (webhookSecret: string, rawBody: Buffer, signature: string) =>
  signatureMatches(webhookSecret, rawBody, signature);

export function createRazorpayProvider(cfg: RazorpayConfig) {
  const base = cfg.baseUrl ?? 'https://api.razorpay.com/v1';
  const doFetch = cfg.fetchImpl ?? fetch;
  const auth = `Basic ${Buffer.from(`${cfg.keyId}:${cfg.keySecret}`).toString('base64')}`;

  async function post(path: string, body: unknown, what: string): Promise<{ id: string }> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method: 'POST',
        headers: { authorization: auth, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      logger.error({ what, reason: (err as Error).name }, 'razorpay request failed');
      throw providerError();
    }
    if (!res.ok) {
      // Status and Razorpay's error code only: never the body (it can echo what we sent).
      let code: string | undefined;
      try {
        code = ((await res.json()) as { error?: { code?: string } }).error?.code;
      } catch {
        code = undefined;
      }
      logger.error({ what, status: res.status, code }, 'razorpay request refused');
      throw providerError();
    }
    const out = (await res.json()) as { id?: unknown };
    if (typeof out.id !== 'string') throw providerError();
    return { id: out.id };
  }

  return {
    name: 'razorpay' as const,
    available: true,
    keyId: cfg.keyId,
    createOrder: (o: { amountPaise: bigint; receipt: string; notes: Record<string, string> }) =>
      post(
        '/orders',
        { amount: Number(o.amountPaise), currency: 'INR', receipt: o.receipt, notes: o.notes },
        'order',
      ),
    refund: (paymentId: string, amountPaise: bigint, notes: Record<string, string>) =>
      post(
        `/payments/${encodeURIComponent(paymentId)}/refund`,
        { amount: Number(amountPaise), notes },
        'refund',
      ),
    verifyPayment: (orderId: string, paymentId: string, signature: string) =>
      paymentSignatureOk(cfg.keySecret, orderId, paymentId, signature),
    verifyWebhook: (rawBody: Buffer, signature: string) =>
      cfg.webhookSecret !== null && webhookSignatureOk(cfg.webhookSecret, rawBody, signature),
  };
}
