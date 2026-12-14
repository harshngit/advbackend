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
