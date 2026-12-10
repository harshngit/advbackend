import { env, isProduction } from '../config/env.js';
import { AppError } from './errors.js';
import { logger } from './logger.js';
import { maskPhone } from './phone.js';
import { withTimeout } from './timeout.js';

/**
 * SMS sending through DLT-registered templates. Each message type maps to one approved template.
 * The notifications module adds more templates and the fallback provider.
 */

async function sendMsg91Flow(templateId: string, phoneE164: string, vars: Record<string, string>) {
  const res = await withTimeout(
    fetch('https://control.msg91.com/api/v5/flow', {
      method: 'POST',
      headers: {
        authkey: env.MSG91_AUTH_KEY ?? '',
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        template_id: templateId,
        short_url: '0',
        recipients: [{ mobiles: phoneE164.replace(/^\+/, ''), ...vars }],
      }),
    }),
    10_000,
    'MSG91 flow',
  );
  const body = (await res.json().catch(() => ({}))) as { type?: string; message?: string };
  if (!res.ok || body.type !== 'success') {
    throw new Error(`MSG91 rejected the message: ${res.status} ${body.message ?? ''}`.trim());
  }
}

export const sms = {
  /** Sends the login / signup OTP. Throws 503 SMS_UNAVAILABLE if the provider fails. */
  async sendOtp(phoneE164: string, code: string): Promise<void> {
    if (env.SMS_PRIMARY_PROVIDER === 'log') {
      if (isProduction) throw new Error('log SMS provider used in production');
      // Development only: the code goes to the console instead of a phone.
      logger.warn(`[dev sms] to ${phoneE164}: Your Advo360 verification code is ${code}`);
      return;
    }
    try {
      await sendMsg91Flow(env.MSG91_TEMPLATE_OTP ?? '', phoneE164, { otp: code });
    } catch (err) {
      logger.error({ err, phone: maskPhone(phoneE164) }, 'OTP SMS failed');
      throw new AppError(503, 'SMS_UNAVAILABLE', "We couldn't send the code. Please try again.", {
        cause: err,
      });
    }
  },
};
