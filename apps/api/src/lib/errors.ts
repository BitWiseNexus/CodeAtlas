import type { ErrorCode, ValidationIssue } from '@codeatlas/shared';

/**
 * An error that is safe to show to API clients. Anything thrown that is not an `AppError`
 * is treated as a bug and reported as a generic 500.
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  /** Extra data for the client. Must never contain secrets or internals. */
  readonly details: unknown;

  constructor(
    code: ErrorCode,
    status: number,
    message: string,
    options: { details?: unknown; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.details = options.details;
  }
}

export function notFound(message = 'Resource not found'): AppError {
  return new AppError('NOT_FOUND', 404, message);
}

export function validationError(issues: readonly ValidationIssue[]): AppError {
  return new AppError('VALIDATION_ERROR', 400, 'Request validation failed', { details: issues });
}

export function rateLimited(retryAfterSeconds: number): AppError {
  return new AppError('RATE_LIMITED', 429, 'Too many requests. Try again shortly.', {
    details: { retryAfterSeconds },
  });
}
