import { z } from 'zod';
import { plainTextField } from '../../lib/plainText.js';

export const BIO_MAX = 500;

/** Advocate "About" (advocates only; shared with PATCH /v1/advocates/me). */
export const bioField = plainTextField(BIO_MAX, 'About');

/** Languages, de-duplicated case-insensitively, keeping the first spelling sent. */
export const languagesField = z
  .array(z.string().trim().min(1, 'Languages cannot be empty.').max(40))
  .max(10, 'Add at most 10 languages.')
  .transform((list) => {
    const seen = new Set<string>();
    return list.filter((l) => {
      const key = l.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  });

/** Fields PATCH /v1/me may change. Everything else on the account is locked here. */
const editable = {
  fullName: z.string().trim().min(2).max(100),
  languages: languagesField,
  city: z.string().trim().min(1).max(100).nullable(),
  // From the upload flow (purpose avatar); null removes the photo.
  avatarFileId: z.string().uuid().nullable(),
  // Advocates only (spec-v1 advocate_profiles.bio). null or "" clears it.
  bio: bioField,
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
