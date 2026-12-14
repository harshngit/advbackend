import { z } from 'zod';

export const BIO_MAX = 500;

/**
 * Plain-text "About" (advocates only). CRLF/CR become LF, control characters other than LF are
 * removed, 3+ line breaks in a row become 2 (one blank line), and the ends are trimmed.
 * No HTML handling: the app shows it as plain text.
 */
export function normalizeBio(text: string): string {
  return (
    text
      .replace(/\r\n?/g, '\n')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g, '')
      .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n')
      .trim()
  );
}

const bio = z
  .string()
  .max(20_000)
  .transform(normalizeBio)
  .pipe(
    z.string().refine((v) => Array.from(v).length <= BIO_MAX, {
      message: `About can be at most ${BIO_MAX} characters.`,
    }),
  )
  .transform((v) => (v === '' ? null : v))
  .nullable();

/** Fields PATCH /v1/me may change. Everything else on the account is locked here. */
const editable = {
  fullName: z.string().trim().min(2).max(100),
  languages: z
    .array(z.string().trim().min(1, 'Languages cannot be empty.').max(40))
    .max(10, 'Add at most 10 languages.')
    // De-duplicated case-insensitively, keeping the first spelling the user sent.
    .transform((list) => {
      const seen = new Set<string>();
      return list.filter((l) => {
        const key = l.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }),
  city: z.string().trim().min(1).max(100).nullable(),
  // From the upload flow (purpose avatar); null removes the photo.
  avatarFileId: z.string().uuid().nullable(),
  // Advocates only (spec-v1 advocate_profiles.bio). null or "" clears it.
  bio,
};
const EDITABLE_KEYS = new Set(Object.keys(editable));

/**
 * Unknown or locked keys (email, phone, role, ...) are rejected one by one, so the
 * 400 names each offending field in `details.fields[].path`.
 */
export const patchMeBody = z
  .object(editable)
  .partial()
  .passthrough()
  .superRefine((value, ctx) => {
    const keys = Object.keys(value);
    for (const key of keys) {
      if (!EDITABLE_KEYS.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `${key} can't be changed here.`,
        });
      }
    }
    if (keys.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Send at least one field.' });
    }
  })
  .transform((value) => ({
    fullName: value.fullName,
    languages: value.languages,
    city: value.city,
    avatarFileId: value.avatarFileId,
    bio: value.bio,
  }));

export type PatchMeBody = z.infer<typeof patchMeBody>;
