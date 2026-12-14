import { randomInt } from 'node:crypto';
import { env } from '../../config/env.js';
import { randomToken } from '../../lib/crypto.js';

/** Digital ID numbers look like ADV-MAH-26-7K3Q9P. Printed on IDs: don't change after launch. */
export const DIGITAL_ID_PREFIX = 'ADV';
/** No 0/O/1/I so the number can be read aloud and typed. */
const ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const ID_RANDOM_CHARS = 6;

export const DIGITAL_ID_NUMBER_PATTERN = /^ADV-[A-Z]{1,6}-\d{2}-[2-9A-HJ-NP-Z]{6}$/;

export function generateIdNumber(councilCode: string, issuedAt = new Date()): string {
  const yy = String(issuedAt.getUTCFullYear() % 100).padStart(2, '0');
  let tail = '';
  for (let i = 0; i < ID_RANDOM_CHARS; i++) tail += ID_ALPHABET[randomInt(ID_ALPHABET.length)];
  return `${DIGITAL_ID_PREFIX}-${councilCode}-${yy}-${tail}`;
}

/** 128-bit random token for the QR link; separate from the printed number. */
export const generateQrToken = () => randomToken(16);

export const QR_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * Only the token is stored; the link is built when read, so the domain can still change
 * (PUBLIC_VERIFY_BASE_URL) until IDs are printed.
 */
export const qrUrlFor = (qrToken: string) => `${env.PUBLIC_VERIFY_BASE_URL}/v/${qrToken}`;
