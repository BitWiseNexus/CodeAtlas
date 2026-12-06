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

export const dependencyStatusSchema = z.enum(['ok', 'down']);

/** State of each backing service the API needs in order to serve requests. */
export const readinessChecksSchema = z.object({
  database: dependencyStatusSchema,
  redis: dependencyStatusSchema,
});

export const readinessSchema = z.object({
  status: z.literal('ready'),
  checks: readinessChecksSchema,
});

/** Response body of `GET /api/v1/health/ready` when every dependency is reachable. */
export const readinessResponseSchema = z.object({
  data: readinessSchema,
});

export type DependencyStatus = z.infer<typeof dependencyStatusSchema>;
export type ReadinessChecks = z.infer<typeof readinessChecksSchema>;
export type ReadinessResponse = z.infer<typeof readinessResponseSchema>;
