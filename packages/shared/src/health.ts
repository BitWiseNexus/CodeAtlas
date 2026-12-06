import { z } from 'zod';

export const healthSchema = z.object({
  status: z.literal('ok'),
  version: z.string(),
});

/** Response body of `GET /api/v1/health`. */
export const healthResponseSchema = z.object({
  data: healthSchema,
});

export type Health = z.infer<typeof healthSchema>;
export type HealthResponse = z.infer<typeof healthResponseSchema>;
