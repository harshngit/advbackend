import { z } from 'zod';
import { CREDITS } from '../../config/credits.js';
import { exactObject } from '../../lib/exactObject.js';
import { requiredLine } from '../../lib/plainText.js';

/** Credits wallet (plans/15d-open-requests.md). Nothing here sells credits or names a price. */
export const LEDGER_KINDS = [
  'starting',
  'purchase',
  'accept',
  'refund',
  'admin_adjust',
  'purchase_reversal',
] as const;

export const ledgerQuery = z
  .object({
    cursor: z.string().max(500).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();
export type LedgerQuery = z.infer<typeof ledgerQuery>;

export const adjustParams = z.object({ id: z.string().uuid() }).strict();
export const adjustBody = exactObject({
  delta: z
    .number()
    .int()
    .min(-CREDITS.maxAdjust)
    .max(CREDITS.maxAdjust)
    .refine((v) => v !== 0, { message: 'Use a number other than 0.' }),
  reason: requiredLine(300, 'Reason'),
});
export type AdjustBody = z.infer<typeof adjustBody>;

export const walletSchema = z.object({
  balance: z.number().int(),
  costPerAccept: z
    .number()
    .int()
    .describe('Credits to accept a new client request today. Each request shows its own cost.'),
});

export const ledgerItem = z.object({
  id: z.string().uuid(),
  kind: z.enum(LEDGER_KINDS),
  delta: z.number().int().describe('Plus = added, minus = used.'),
  balanceAfter: z.number().int(),
  openRequestId: z.string().uuid().nullable().describe('Set for accept and refund.'),
  createdAt: z.string().datetime(),
});
export type LedgerItem = z.infer<typeof ledgerItem>;

export const adminCredits = z.object({
  advocateId: z.string().uuid(),
  balance: z.number().int(),
  items: z.array(ledgerItem.extend({ note: z.string().nullable() })),
  nextCursor: z.string().nullable(),
});
