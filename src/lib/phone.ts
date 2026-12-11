import { z } from 'zod';

const INDIAN_MOBILE = /^(?:\+91|0091|91|0)?([6-9]\d{9})$/;

/**
 * Normalises an Indian mobile number to E.164 (`+91XXXXXXXXXX`).
 * Accepts `+91 98220 41187`, `919822041187`, `09822041187`, `9822041187`, with spaces, dashes
 * or brackets. Returns null for anything that isn't a valid Indian mobile number.
 */
export function normaliseIndianMobile(input: string): string | null {
  const compact = input.replace(/[\s\-().]/g, '');
  const match = INDIAN_MOBILE.exec(compact);
  return match ? `+91${match[1]}` : null;
}

/** Zod field: an Indian mobile number, output normalised to E.164. */
export const indianMobile = z.string().transform((value, ctx) => {
  const normalised = normaliseIndianMobile(value);
  if (!normalised) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Enter a valid Indian mobile number.' });
    return z.NEVER;
  }
  return normalised;
});

/**
 * Zod field for sign-up: exactly 10 digits, an Indian mobile (starts 6-9), e.g. `9822041187`.
 * Output is E.164 (`+919822041187`), the format stored in `users.phone_e164`.
 */
export const tenDigitMobile = z
  .string()
  .trim()
  .regex(/^[6-9]\d{9}$/, 'Enter a 10-digit mobile number (starting with 6, 7, 8 or 9).')
  .transform((digits) => `+91${digits}`);

/** `+919822041187` → `+91 ••••• •1187` for logs and messages. */
export function maskPhone(e164: string): string {
  return `${e164.slice(0, 3)} ••••• •${e164.slice(-4)}`;
}
