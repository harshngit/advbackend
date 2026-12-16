import { z } from 'zod';

export const userIdParams = z.object({ id: z.string().uuid() });
export const listBlocksQuery = z
  .object({
    cursor: z.string().max(500).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
export type ListBlocksQuery = z.infer<typeof listBlocksQuery>;

export const blockItem = z.object({
  userId: z.string().uuid(),
  name: z.string().nullable(),
  photoUrl: z.string().url().nullable(),
  blockedAt: z.string().datetime(),
});
export type BlockItem = z.infer<typeof blockItem>;
