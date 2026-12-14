import { z } from 'zod';

/** Unknown-format tokens are a plain 404 in the service; this only caps the length. */
export const qrTokenParams = z.object({ qrToken: z.string().min(1).max(128) }).strict();

export const myDigitalIdResponse = z.object({
  idNumber: z.string(),
  qrUrl: z.string().url(),
  issuedAt: z.string().datetime(),
  status: z.literal('active'),
  walletPassUrl: z.string().url().nullable(),
});

export const publicVerificationResponse = z.object({
  status: z.enum(['verified', 'suspended', 'revoked']),
  name: z.string(),
  enrolmentNo: z.string().nullable(),
  stateBarCouncil: z.string().nullable(),
  idNumber: z.string(),
  verifiedSince: z.string().datetime().nullable(),
  photoUrl: z.string().url().nullable(),
});
