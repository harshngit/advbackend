import { z } from 'zod';
import { COUNCIL_CODES, PRACTICE_AREAS } from './enrolment.config.js';

/**
 * Bodies for the 4 enrolment steps (spec-v1 §6.3). `.strict()`: an unknown field is a 400 that
 * names it. The enrolment number's format is checked in the service (422 ENROLMENT_NUMBER_INVALID).
 */
const fileId = z.string().uuid();

export const photoBody = z.object({ fileId }).strict();

export const detailsBody = z
  .object({
    rollName: z.string().trim().min(2).max(100),
    stateBarCouncil: z.enum(COUNCIL_CODES),
    enrolmentNo: z.string().trim().min(3).max(40),
    primaryCourtId: z.string().uuid(),
    barAssociation: z.string().trim().min(2).max(150),
    practiceAreas: z
      .array(z.enum(PRACTICE_AREAS))
      .min(1, 'Pick at least one practice area.')
      .max(PRACTICE_AREAS.length)
      .refine((list) => new Set(list).size === list.length, 'Each practice area only once.'),
  })
  .strict();

export const certificateBody = z.object({ fileId }).strict();

export const idCardBody = z
  .object({ frontFileId: fileId, backFileId: fileId })
  .strict()
  .refine((b) => b.frontFileId !== b.backFileId, {
    path: ['backFileId'],
    message: 'Front and back must be different files.',
  });

export type DetailsBody = z.infer<typeof detailsBody>;
export type IdCardBody = z.infer<typeof idCardBody>;
