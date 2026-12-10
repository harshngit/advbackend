/** Error codes from spec §2. Modules may add their own (e.g. `SOS_ALREADY_ACTIVE`). */
export const ErrorCode = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  FORBIDDEN: 'FORBIDDEN',
  ADVOCATE_NOT_VERIFIED: 'ADVOCATE_NOT_VERIFIED',
  PREMIUM_REQUIRED: 'PREMIUM_REQUIRED',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  RATE_LIMITED: 'RATE_LIMITED',
  INTERNAL: 'INTERNAL',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
} as const;

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode] | (string & {});

/** One invalid input, reported under `details.fields`. */
export interface FieldError {
  location: 'body' | 'query' | 'params' | 'headers';
  path: string;
  message: string;
  code: string;
}

/**
 * The only error type services should throw for expected failures.
 * `message` is shown to the user by the app, so keep it plain and free of internals.
 */
export class AppError extends Error {
  readonly status: number;
  readonly code: ErrorCodeValue;
  readonly details?: Record<string, unknown>;
  /** Sent as the Retry-After header (seconds) on 429 / 503. */
  readonly retryAfterSec?: number;

  constructor(
    status: number,
    code: ErrorCodeValue,
    message: string,
    options: { details?: Record<string, unknown>; retryAfterSec?: number; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = options.details;
    this.retryAfterSec = options.retryAfterSec;
  }

  /** 400 VALIDATION_FAILED with `details.fields`. */
  static validation(fields: FieldError[], message = 'Some fields are missing or invalid.') {
    return new AppError(400, ErrorCode.VALIDATION_FAILED, message, { details: { fields } });
  }

  static unauthenticated(message = 'Please sign in to continue.') {
    return new AppError(401, ErrorCode.UNAUTHENTICATED, message);
  }

  static tokenExpired(message = 'Your session has expired.') {
    return new AppError(401, ErrorCode.TOKEN_EXPIRED, message);
  }

  static forbidden(
    message = "You don't have access to this.",
    code: ErrorCodeValue = ErrorCode.FORBIDDEN,
  ) {
    return new AppError(403, code, message);
  }

  static notFound(message = 'Not found.') {
    return new AppError(404, ErrorCode.NOT_FOUND, message);
  }

  /** 409: the request conflicts with the current state. */
  static conflict(code: ErrorCodeValue, message: string, details?: Record<string, unknown>) {
    return new AppError(409, code, message, { details });
  }

  /** 422: well-formed request that breaks a business rule. */
  static businessRule(code: ErrorCodeValue, message: string, details?: Record<string, unknown>) {
    return new AppError(422, code, message, { details });
  }

  static rateLimited(
    retryAfterSec: number,
    message = 'Too many requests. Please try again later.',
  ) {
    return new AppError(429, ErrorCode.RATE_LIMITED, message, { retryAfterSec });
  }

  static serviceUnavailable(message = 'Service temporarily unavailable.') {
    return new AppError(503, ErrorCode.SERVICE_UNAVAILABLE, message);
  }
}
