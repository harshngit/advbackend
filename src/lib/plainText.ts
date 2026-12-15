import { z } from 'zod';

/**
 * Cleans user-written plain text (bio, chamber address): CRLF/CR become LF, control characters
 * other than LF are removed, 3+ line breaks in a row become 2 (one blank line), ends trimmed.
 * No HTML handling: apps show it as plain text.
 */
export function normalizePlainText(text: string): string {
  return (
    text
      .replace(/\r\n?/g, '\n')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g, '')
      .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n')
      .trim()
  );
}

/** One line of text (titles, labels): control characters and runs of whitespace → one space, trimmed. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;

export function normalizeSingleLine(text: string): string {
  return text.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
}

const maxChars = (max: number, label: string) =>
  z.string().refine((v) => Array.from(v).length <= max, {
    message: `${label} can be at most ${max} characters.`,
  });

/** A required single-line field (e.g. a case title): cleaned, 1..max characters. */
export function requiredLine(max: number, label: string) {
  return z
    .string()
    .max(2_000)
    .transform(normalizeSingleLine)
    .pipe(maxChars(max, label).refine((v) => v.length > 0, { message: `${label} is required.` }));
}

/** An optional single-line field: cleaned, max `max`; `null`, `""` or whitespace → null. */
export function optionalLine(max: number, label: string) {
  return z
    .string()
    .max(2_000)
    .transform(normalizeSingleLine)
    .pipe(maxChars(max, label))
    .transform((v) => (v === '' ? null : v))
    .nullable();
}

/** A required multi-line text (e.g. a case note): cleaned like `normalizePlainText`, 1..max. */
export function requiredText(max: number, label: string) {
  return z
    .string()
    .max(50_000)
    .transform(normalizePlainText)
    .pipe(maxChars(max, label).refine((v) => v.length > 0, { message: `${label} is required.` }));
}

/**
 * A nullable plain-text field: cleaned, max `max` characters (code points, counted after
 * cleaning). `null`, `""` or only whitespace → null (clears it).
 */
export function plainTextField(max: number, label: string) {
  return z
    .string()
    .max(20_000)
    .transform(normalizePlainText)
    .pipe(
      z.string().refine((v) => Array.from(v).length <= max, {
        message: `${label} can be at most ${max} characters.`,
      }),
    )
    .transform((v) => (v === '' ? null : v))
    .nullable();
}
