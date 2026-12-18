import { z } from 'zod';
import { exactObject } from '../../lib/exactObject.js';
import { authorSchema } from '../feed/feed.schemas.js';

/** Module 18c: follows, connections, suggestions (plans/18-feed-proxy.md B-b). */
export const idParams = z.object({ id: z.string().uuid() });
const page = {
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
};
export const pageQuery = z.object(page).strict();
export type PageQuery = z.infer<typeof pageQuery>;

export const listConnectionsQuery = z
  .object({ status: z.enum(['accepted', 'incoming', 'outgoing']).default('accepted'), ...page })
  .strict();
export type ListConnectionsQuery = z.infer<typeof listConnectionsQuery>;

export const connectBody = exactObject({ userId: z.string().uuid() });
export type ConnectBody = z.infer<typeof connectBody>;

export const connectionSchema = z.object({
  id: z.string().uuid(),
  status: z.enum(['pending', 'accepted']),
  /** incoming: they asked me; outgoing: I asked them. */
  direction: z.enum(['incoming', 'outgoing']),
  person: authorSchema,
  createdAt: z.string().datetime(),
  respondedAt: z.string().datetime().nullable(),
});
export type ConnectionItem = z.infer<typeof connectionSchema>;

export const suggestionSchema = authorSchema.extend({
  mutualConnections: z.number().int(),
});
export type SuggestionItem = z.infer<typeof suggestionSchema>;
