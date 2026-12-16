import { z } from 'zod';
import { practiceAreasSchema } from '../../config/practice-areas.js';
import { plainTextField } from '../../lib/plainText.js';
import { bioField, languagesField } from '../me/me.schemas.js';
import { chamberLocationField } from './nearby.schemas.js';

export const CHAMBER_ADDRESS_MAX = 200;

/** Fields PATCH /v1/advocates/me may change (spec-v1 §6.2 + primaryCourtId). */
const editable = {
  bio: bioField,
  // Free text, same cleaning as bio; null or "" clears it.
  chamberAddress: plainTextField(CHAMBER_ADDRESS_MAX, 'Chamber address'),
  practiceAreas: practiceAreasSchema,
  languages: languagesField,
  openToWork: z.boolean(),
  primaryCourtId: z.string().uuid(),
  chamberLocation: chamberLocationField,
};
const EDITABLE_KEYS = new Set(Object.keys(editable));

/** Roll fields: checked by the verifier, locked here (change them through a new enrolment). */
const LOCKED_ROLL_FIELDS = new Set(['rollName', 'stateBarCouncil', 'enrolmentNo', 'enrolmentYear']);

/** Unknown or locked keys are rejected one by one, so the 400 names each in details.fields. */
export const patchAdvocateMeBody = z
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
          message: LOCKED_ROLL_FIELDS.has(key)
            ? `${key} is part of your verified enrolment and can't be changed here.`
            : `${key} can't be changed here.`,
        });
      }
    }
    if (keys.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Send at least one field.' });
    }
  })
  .transform((value) => ({
    bio: value.bio,
    chamberAddress: value.chamberAddress,
    practiceAreas: value.practiceAreas,
    languages: value.languages,
    openToWork: value.openToWork,
    primaryCourtId: value.primaryCourtId,
    chamberLocation: value.chamberLocation,
  }));

export type PatchAdvocateMeBody = z.infer<typeof patchAdvocateMeBody>;
