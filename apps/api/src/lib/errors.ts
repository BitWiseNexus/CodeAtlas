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

/** The request is valid but clashes with what already exists. */
export function conflict(message: string): AppError {
  return new AppError('CONFLICT', 409, message);
}

/** GitHub no longer grants access to the repository; only viewing and removing it are allowed. */
export function repositoryAccessRevoked(): AppError {
  return new AppError(
    'REPOSITORY_ACCESS_REVOKED',
    403,
    'Access to this repository was removed on GitHub.',
  );
}

export function validationError(issues: readonly ValidationIssue[]): AppError {
  return new AppError('VALIDATION_ERROR', 400, 'Request validation failed', { details: issues });
}

export function rateLimited(retryAfterSeconds: number): AppError {
  return new AppError('RATE_LIMITED', 429, 'Too many requests. Try again shortly.', {
    details: { retryAfterSeconds },
  });
}

export function unauthenticated(): AppError {
  return new AppError('UNAUTHENTICATED', 401, 'Sign in to continue');
}

export function csrfRejected(): AppError {
  return new AppError('CSRF_REJECTED', 403, 'Request rejected: it did not come from the web app');
}

/** The stored GitHub authorization can no longer be used; the user has to sign in again. */
export function githubReauthRequired(): AppError {
  return new AppError(
    'GITHUB_REAUTH_REQUIRED',
    401,
    'Your GitHub authorization has expired. Sign in again to continue.',
  );
}

export function githubUnavailable(cause?: unknown): AppError {
  return new AppError(
    'GITHUB_UNAVAILABLE',
    502,
    'GitHub could not be reached. Try again shortly.',
    {
      cause,
    },
  );
}

export function serviceUnavailable(message: string, cause?: unknown): AppError {
  return new AppError('SERVICE_UNAVAILABLE', 503, message, { cause });
}

/** The request is well-formed, but what it asks for cannot be done for this resource. */
export function unsupported(message: string): AppError {
  return new AppError('UNSUPPORTED', 422, message);
}
