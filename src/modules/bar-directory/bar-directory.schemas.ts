import { z } from 'zod';
import { advocateCard } from '../advocates/nearby.schemas.js';
import { courtItemLive } from '../courts/courts.schemas.js';

/** Module 20b: the "Bar association" section of the Digital Diary, grouped by court. */
const page = {
  cursor: z.string().max(600).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
};
const term = (label: string) =>
  z.string().trim().min(2, `${label}: at least 2 characters.`).max(80).optional();

export const courtsQuery = z
  .object({
    /** Part of the court's name. */
    q: term('q'),
    state: term('state'),
    district: term('district'),
    ...page,
  })
  .strict();
export type CourtsQuery = z.infer<typeof courtsQuery>;

export const courtParams = z.object({ courtId: z.string().uuid() }).strict();

export const advocatesQuery = z
  .object({
    /** Part of the advocate's name. */
    q: term('q'),
    ...page,
  })
  .strict();
export type AdvocatesQuery = z.infer<typeof advocatesQuery>;

export const directoryCourt = z.object({
  court: courtItemLive,
  /** Listed advocates you can see (you included). */
  advocateCount: z.number().int(),
  /** Your own primary court (always listed first). */
  isMine: z.boolean(),
});
export type DirectoryCourt = z.infer<typeof directoryCourt>;

export const directoryAdvocate = advocateCard.extend({
  /** This card is you. */
  isMe: z.boolean(),
});
export type DirectoryAdvocate = z.infer<typeof directoryAdvocate>;
