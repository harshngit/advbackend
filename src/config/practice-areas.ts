import { z } from 'zod';

/**
 * Practice areas (spec-v1 §5.2), in ONE place for every module: enrolment, the advocate
 * profile, and later search / leads. Change the list here only.
 */
export const PRACTICE_AREAS = [
  'criminal',
  'civil',
  'family',
  'property',
  'consumer',
  'labour',
] as const;
export type PracticeArea = (typeof PRACTICE_AREAS)[number];

/** 1 to 6 distinct values from the list, order kept as sent. */
export const practiceAreasSchema = z
  .array(z.enum(PRACTICE_AREAS))
  .min(1, 'Pick at least one practice area.')
  .max(PRACTICE_AREAS.length)
  .refine((list) => new Set(list).size === list.length, 'Each practice area only once.');
