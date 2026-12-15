import { AppError } from './errors.js';

/**
 * Opaque keyset cursors for `{ items, nextCursor }` lists: a JSON array of the sort values of the
 * last item (strings or null), base64url-encoded. The app passes it back unchanged.
 */
export type CursorValue = string | null;

export function encodeCursor(values: CursorValue[]): string {
  return Buffer.from(JSON.stringify(values), 'utf8').toString('base64url');
}

const invalidCursor = () =>
  AppError.validation([
    { location: 'query', path: 'cursor', message: 'Invalid cursor.', code: 'invalid_string' },
  ]);

/**
 * Decodes a cursor made by `encodeCursor` with exactly `length` values. `check` validates each value
 * (e.g. a UUID or a date); anything else → 400 VALIDATION_FAILED on path `cursor`.
 */
export function decodeCursor(
  cursor: string,
  checks: ((value: CursorValue) => boolean)[],
): CursorValue[] {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor();
  }
  if (
    !Array.isArray(value) ||
    value.length !== checks.length ||
    !value.every((v, i) => (v === null || typeof v === 'string') && checks[i]!(v as CursorValue))
  ) {
    throw invalidCursor();
  }
  return value as CursorValue[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const isUuidValue = (v: CursorValue) => typeof v === 'string' && UUID.test(v);
export const isDateValue = (v: CursorValue) => typeof v === 'string' && DATE.test(v);
export const isDateOrNull = (v: CursorValue) => v === null || isDateValue(v);
