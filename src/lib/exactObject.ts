import { z } from 'zod';

/**
 * An object that rejects unknown keys one by one (so the 400 names each in details.fields, like
 * PATCH /v1/advocates/me), reported together with the other field errors. `atLeastOne` for PATCH.
 */
export function exactObject<T extends z.ZodRawShape>(
  shape: T,
  options: { atLeastOne?: boolean } = {},
) {
  const known = new Set(Object.keys(shape));
  const object = z.object(shape);
  return z.preprocess(
    (value, ctx) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const key of Object.keys(value)) {
          if (!known.has(key)) {
            ctx.addIssue({ code: 'custom', path: [key], message: 'This is not a field here.' });
          }
        }
      }
      return value;
    },
    options.atLeastOne
      ? object.refine((v) => Object.values(v).some((x) => x !== undefined), {
          message: 'Send at least one field.',
        })
      : object,
  );
}
