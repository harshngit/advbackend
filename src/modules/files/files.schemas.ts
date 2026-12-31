import { z } from 'zod';
import { FILE_PURPOSES } from './purposes.js';

/** POST /v1/files/uploads. MIME / size / duration rules per purpose are checked in the service. */
export const createUploadBody = z
  .object({
    purpose: z.enum(FILE_PURPOSES),
    mime: z
      .string()
      .trim()
      .toLowerCase()
      .min(3)
      .max(127)
      .regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/, 'Must be a MIME type like image/jpeg.'),
    sizeBytes: z.number().int().positive('Must be at least 1 byte.'),
    sha256: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[0-9a-f]{64}$/, 'Must be the SHA-256 of the file as 64 hex characters.'),
    // Each purpose has its own limit (chat voice 600 s; sos_audio none): only a sanity cap here.
    durationSec: z.number().int().min(1).max(86_400).optional(),
  })
  .strict();

export type CreateUploadBody = z.infer<typeof createUploadBody>;

export const fileParams = z.object({ id: z.string().uuid() });
export type FileParams = z.infer<typeof fileParams>;

/** Signed link token for the local driver content routes. */
export const contentQuery = z.object({ token: z.string().max(200).optional() });
export type ContentQuery = z.infer<typeof contentQuery>;
