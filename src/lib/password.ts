import { createHash, randomBytes } from 'node:crypto';
import { argon2id, argon2Verify } from 'hash-wasm';
import { env } from '../config/env.js';
import { logger } from './logger.js';
import { withTimeout } from './timeout.js';

// OWASP Password Storage Cheat Sheet: argon2id, 19 MiB, 2 iterations, 1 lane.
const ARGON2 = { memorySize: 19_456, iterations: 2, parallelism: 1, hashLength: 32 } as const;

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

export async function hashPassword(password: string): Promise<string> {
  return argon2id({ ...ARGON2, password, salt: randomBytes(16), outputType: 'encoded' });
}

export async function verifyPassword(encodedHash: string, password: string): Promise<boolean> {
  try {
    return await argon2Verify({ password, hash: encodedHash });
  } catch {
    return false;
  }
}

let dummyHash: Promise<string> | undefined;

/** Burns the same time as a real check, so unknown emails can't be told apart by timing. */
export async function verifyAgainstDummy(password: string): Promise<void> {
  dummyHash ??= hashPassword(randomBytes(16).toString('hex'));
  await verifyPassword(await dummyHash, password);
}

// Checked even when the HIBP lookup is off or unreachable.
const COMMON_PASSWORDS = new Set([
  '12345678',
  '123456789',
  '1234567890',
  '87654321',
  '11111111',
  '00000000',
  '12341234',
  'password',
  'password1',
  'password123',
  'passw0rd',
  'qwerty123',
  'qwertyuiop',
  'iloveyou',
  'admin123',
  'welcome1',
  'welcome123',
  'abc12345',
  'abcd1234',
  'letmein1',
  'sunshine',
  'princess',
  'football',
  'baseball',
  'superman',
  'trustno1',
  'india123',
  'advo3600',
  'advocate',
  'advocate123',
  'lawyer123',
]);

/**
 * True if the password is common or appears in the Have I Been Pwned corpus. HIBP is queried with
 * the first 5 hex chars of the SHA-1 only (k-anonymity), padded responses. Fails open on network
 * errors: an outage must not block sign-up.
 */
export async function isBreachedPassword(password: string): Promise<boolean> {
  if (COMMON_PASSWORDS.has(password.toLowerCase())) return true;
  if (env.PASSWORD_BREACH_CHECK === 'off') return false;

  const sha1 = createHash('sha1').update(password).digest('hex').toUpperCase();
  const prefix = sha1.slice(0, 5);
  const suffix = sha1.slice(5);
  try {
    const res = await withTimeout(
      fetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
        headers: { 'Add-Padding': 'true', 'User-Agent': 'advo360-backend' },
      }),
      2_000,
      'HIBP lookup',
    );
    if (!res.ok) throw new Error(`HIBP responded ${res.status}`);
    const body = await res.text();
    return body.split('\n').some((line) => {
      const [hashSuffix, count] = line.trim().split(':');
      return hashSuffix === suffix && Number(count) > 0;
    });
  } catch (err) {
    logger.warn({ err }, 'breached-password check unavailable; allowing password');
    return false;
  }
}
