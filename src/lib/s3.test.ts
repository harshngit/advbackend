import { describe, expect, it } from 'vitest';
import { AppError } from './errors.js';
import { toStorageError } from './s3.js';

describe('toStorageError', () => {
  it('turns storage misconfiguration into 503 SERVICE_UNAVAILABLE', () => {
    for (const name of [
      'CredentialsProviderError',
      'InvalidAccessKeyId',
      'NoSuchBucket',
      'AccessDenied',
    ]) {
      const err = Object.assign(new Error('boom'), { name });
      const mapped = toStorageError(err);
      expect(mapped, name).toBeInstanceOf(AppError);
      expect((mapped as AppError).status).toBe(503);
      expect((mapped as AppError).code).toBe('SERVICE_UNAVAILABLE');
    }
    const byMessage = toStorageError(new Error('Could not load credentials from any providers'));
    expect((byMessage as AppError).status).toBe(503);
  });

  it('passes other errors through unchanged', () => {
    const err = new Error('network down');
    expect(toStorageError(err)).toBe(err);
  });
});
