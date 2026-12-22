import { createHash } from 'node:crypto';
import express, { type Request, type Response, Router } from 'express';
import { AppError } from '../../lib/errors.js';
import { asyncHandler } from '../../lib/http.js';
import { logger } from '../../lib/logger.js';
import { paymentProvider } from '../../lib/providers/payments.js';
import { type RazorpayEvent, receiveRazorpayEvent } from './payments.service.js';

/**
 * POST /v1/webhooks/razorpay (plans/22-monetisation-recording.md §3). No user auth: the
 * X-Razorpay-Signature (HMAC-SHA256 of the raw body with RAZORPAY_WEBHOOK_SECRET) is required;
 * missing / bad, or payments off → 401 WEBHOOK_SIGNATURE_INVALID and nothing changes. Mounted
 * before express.json (raw body). Deduped on x-razorpay-event-id (database). Never logs the body.
 */
export const razorpayWebhookRouter = Router();

const invalid = () =>
  new AppError(401, 'WEBHOOK_SIGNATURE_INVALID', 'The webhook signature is missing or invalid.');

razorpayWebhookRouter.post(
  '/',
  express.raw({ type: () => true, limit: '256kb' }),
  asyncHandler(async (req: Request, res: Response) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const signature = req.get('x-razorpay-signature');
    const p = paymentProvider();
    if (!signature || !p.verifyWebhook || !p.verifyWebhook(raw, signature)) throw invalid();
    let evt: RazorpayEvent;
    try {
      evt = JSON.parse(raw.toString('utf8')) as RazorpayEvent;
    } catch {
      throw AppError.validation([
        { location: 'body', path: '', message: 'The body is not JSON.', code: 'custom' },
      ]);
    }
    // Razorpay sends x-razorpay-event-id; without it, the body hash is the id.
    const eventId =
      req.get('x-razorpay-event-id')?.slice(0, 100) ??
      `sha256:${createHash('sha256').update(raw).digest('hex')}`;
    const fresh = await receiveRazorpayEvent(eventId, evt);
    logger.info({ event: evt.event, duplicate: !fresh }, 'razorpay webhook');
    res.status(200).json({ ok: true, duplicate: !fresh });
  }),
);
