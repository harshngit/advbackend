import pino from 'pino';
import { env, isDevelopment } from '../config/env.js';

/**
 * Paths that must never reach the logs (OTPs, tokens, credentials, Apple payloads).
 * `*.x` matches one level deep; add explicit paths for anything nested further.
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'headers.authorization',
  '*.otp',
  '*.otpHash',
  '*.password',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.apnsToken',
  '*.signedTransaction',
  '*.signedPayload',
  // SOS video (LiveKit): join tokens, API secret, webhook signature header.
  'providerData.token',
  '*.providerData.token',
  '*.*.providerData.token',
  'apiSecret',
  '*.apiSecret',
  '*.authorization',
  // Razorpay (Module 22): Checkout signature, webhook signature header, key secret.
  '*.razorpaySignature',
  'req.headers["x-razorpay-signature"]',
  '*.keySecret',
  '*.webhookSecret',
];

export const logger = pino({
  level: env.LOG_LEVEL,
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
  formatters: {
    level: (label) => ({ level: label }),
  },
  transport: isDevelopment
    ? {
        target: 'pino-pretty',
        options: { colorize: true, translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname' },
      }
    : undefined,
});

export type Logger = typeof logger;
