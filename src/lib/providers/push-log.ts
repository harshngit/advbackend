import { randomUUID } from 'node:crypto';
import { logger } from '../logger.js';
import type { PushProvider } from './types.js';

/**
 * Default push provider: records the push (delivery row `sent`, provider `log`) and writes one log
 * line. Nothing reaches a phone. The token is never logged, only its last 6 characters.
 */
export const logPushProvider: PushProvider = {
  name: 'log',
  async send(message) {
    const messageId = `log-${randomUUID()}`;
    logger.info(
      {
        push: 'log',
        platform: message.platform,
        token: `…${message.token.slice(-6)}`,
        title: message.title,
        type: message.data.type,
        notificationId: message.data.notificationId,
        messageId,
      },
      'push (log provider, not sent)',
    );
    return { ok: true, messageId };
  },
};
