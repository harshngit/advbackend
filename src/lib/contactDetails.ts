/**
 * Does a text give a way to reach the writer outside the app (phone, email, link)? Used where the
 * text is shown to people who must not get the contact (open client requests). Dates, amounts, case
 * numbers and PIN codes are fine.
 */
const EMAIL = /[^\s@]+\s?@\s?[^\s@]+\.[a-z]{2,}/i;
const LINK =
  /(?:https?:\/\/|www\.|\b(?:wa|t)\.me\b|\b[a-z0-9-]{2,}\.(?:com|in|org|net|info|biz|me|io|app|link)\b)/i;
const DATE = /\b\d{1,2}\s?[-./]\s?\d{1,2}\s?[-./]\s?\d{2,4}\b/g;
/** 10 or more digits in a row, also when split by spaces, dots, dashes or brackets. */
const PHONE = /\d(?:[\s().\-–]{0,3}\d){9,}/;

/** Devanagari, Bengali, Gujarati, Tamil… digits → 0-9. */
function latinDigits(text: string): string {
  return text.replace(/\p{Nd}/gu, (ch) => {
    const code = ch.codePointAt(0)!;
    if (code < 128) return ch;
    let zero = code;
    while (code - zero < 9 && /\p{Nd}/u.test(String.fromCodePoint(zero - 1))) zero -= 1;
    return String(code - zero);
  });
}

export function hasContactDetails(text: string): boolean {
  const plain = latinDigits(text);
  return EMAIL.test(plain) || LINK.test(plain) || PHONE.test(plain.replace(DATE, ' | '));
}
