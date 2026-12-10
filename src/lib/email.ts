import { env, isProduction } from '../config/env.js';
import { logger } from './logger.js';
import { withTimeout } from './timeout.js';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  /** Provider tag for analytics, e.g. 'email-verify'. */
  tag?: string;
}

async function sendPostmark(message: EmailMessage): Promise<void> {
  const res = await withTimeout(
    fetch('https://api.postmarkapp.com/email', {
      method: 'POST',
      headers: {
        'X-Postmark-Server-Token': env.POSTMARK_SERVER_TOKEN ?? '',
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        From: env.EMAIL_FROM,
        To: message.to,
        Subject: message.subject,
        TextBody: message.text,
        Tag: message.tag,
        MessageStream: 'outbound',
      }),
    }),
    10_000,
    'Postmark send',
  );
  if (!res.ok) throw new Error(`Postmark responded ${res.status}: ${await res.text()}`);
}

export const email = {
  /** Transactional email. Callers decide whether a failure is fatal for their request. */
  async send(message: EmailMessage): Promise<void> {
    if (env.EMAIL_PROVIDER === 'log') {
      if (isProduction) throw new Error('log email provider used in production');
      logger.warn(`[dev email] to ${message.to}: ${message.subject}\n${message.text}`);
      return;
    }
    await sendPostmark(message);
  },
};
