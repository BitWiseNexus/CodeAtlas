import { z } from 'zod';

/**
 * Error codes the API currently returns. New codes are added here in the phase that
 * introduces them, so both apps agree on the list.
 */
export const errorCodeSchema = z.enum([
  'VALIDATION_ERROR',
  'UNAUTHENTICATED',
  'GITHUB_REAUTH_REQUIRED',
  'CSRF_REJECTED',
  'REPOSITORY_ACCESS_REVOKED',
  'AI_ACK_REQUIRED',
  'NOT_FOUND',
  'CONFLICT',
  'REPOSITORY_NOT_READY',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED',
  'RATE_LIMITED',
  'AI_QUOTA_EXHAUSTED',
  'INTERNAL_ERROR',
  'GITHUB_UNAVAILABLE',
  'AI_UNAVAILABLE',
  'SERVICE_UNAVAILABLE',
]);

export type ErrorCode = z.infer<typeof errorCodeSchema>;

/** One problem found while validating a request. `path` is e.g. `body.query`. */
export const validationIssueSchema = z.object({
  path: z.string(),
  message: z.string(),
});

export type ValidationIssue = z.infer<typeof validationIssueSchema>;

/**
 * Error envelope returned by every failing API request.
 *
 * `code` is a plain string here (not the enum) so that a client built against an older
 * version of this package still accepts codes added later. `details` varies by code:
 * a list of validation issues, failed readiness checks, a quota reset time, ...
 */
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
    requestId: z.string(),
  }),
});

export type ApiError = z.infer<typeof apiErrorSchema>;
