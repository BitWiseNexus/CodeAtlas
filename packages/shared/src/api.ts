import { z } from 'zod';

/**
 * Error envelope returned by every failing API request.
 * `details` varies by error code (validation issues, quota reset time, ...).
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
