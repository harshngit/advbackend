import { BLOCKED_WORDS } from '../../config/feed.js';
import { AppError } from '../../lib/errors.js';

/**
 * Auto-moderation before publishing a post or comment (plans/18-feed-proxy.md B-c / B-d):
 * contact details, ID numbers, swear words and fee mentions → 422 with a clear message.
 * Cheap and explainable; anything else goes through reports.
 */
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/u;
/** Indian mobile: optional +91 / 0, then 10 digits starting 6-9 (spaces / dashes allowed). */
const PHONE = /(?<![\d])(?:\+?91[\s-]?|0)?[6-9](?:[\s-]?\d){9}(?![\d])/;
/** Aadhaar-like: 12 digits, in groups of 4 or not. */
const AADHAAR = /(?<![\d])\d{4}[\s-]?\d{4}[\s-]?\d{4}(?![\d])/;
/** PAN: 5 letters, 4 digits, 1 letter. */
const PAN = /\b[A-Za-z]{5}\d{4}[A-Za-z]\b/;
/** Money next to a number (₹500, Rs. 5,000, 5000/-, INR 200, 300 rupees) or "fee(s) … 500". */
const FEE = [
  /(?:₹|\brs\.?|\binr\b|\brupees?\b)\s*\d/i,
  /\d[\d,.]*\s*(?:\/-|₹|\brs\b\.?|\brupees?\b|\binr\b)/i,
  /\b(?:fees?|charges?|charging)\b[^.\n]{0,25}\d/i,
];
const WORDS = new RegExp(`\\b(?:${BLOCKED_WORDS.join('|')})\\b`, 'i');

const refuse = (code: string, message: string) => AppError.businessRule(code, message);

/** Throws 422 when the text breaks a rule. `what` is "post" or "comment". */
export function checkText(text: string | null | undefined, what: 'post' | 'comment'): void {
  if (!text) return;
  if (AADHAAR.test(text) || PAN.test(text)) {
    throw refuse(
      'ID_NUMBERS_NOT_ALLOWED',
      `ID numbers (Aadhaar, PAN) are not allowed in a ${what}.`,
    );
  }
  if (EMAIL.test(text) || PHONE.test(text)) {
    throw refuse(
      'CONTACT_DETAILS_NOT_ALLOWED',
      `Phone numbers and email addresses are not allowed in a ${what}.`,
    );
  }
  if (WORDS.test(text)) {
    throw refuse('LANGUAGE_NOT_ALLOWED', `Please keep the language of your ${what} professional.`);
  }
  if (FEE.some((re) => re.test(text))) {
    throw refuse(
      'FEES_NOT_ALLOWED_IN_POSTS',
      `Fees and charges can't be mentioned in a ${what} (Bar Council rules on advertising).`,
    );
  }
}
