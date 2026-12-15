import { AppError } from '../../lib/errors.js';

/** Errors shared by the case, hearing, note, fee and document services. */
export const caseNotFound = () => AppError.notFound('Case not found.');

export const caseDisposed = () =>
  AppError.conflict(
    'CASE_DISPOSED',
    'This case is closed. Reopen it (disposed: false) before adding hearings.',
  );

export const bodyFieldError = (path: string, message: string) =>
  AppError.validation([{ location: 'body', path, message, code: 'custom' }]);

export const iso = (d: Date | string | null): string | null =>
  d === null ? null : new Date(d).toISOString();
