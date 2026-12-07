import { z } from 'zod';

/** What a model is used for. Code names roles; configuration maps them to model IDs. */
export const aiRoleSchema = z.enum(['fast', 'quality', 'embedding']);
export type AiRole = z.infer<typeof aiRoleSchema>;

export const aiRoleUsageSchema = z.object({
  role: aiRoleSchema,
  /** The model configured for the role. */
  model: z.string(),
  /** Requests and input tokens counted since the daily quota last reset. */
  requestsToday: z.number().int().nonnegative(),
  tokensToday: z.number().int().nonnegative(),
  /** The configured limits this server keeps to. */
  limits: z.object({
    requestsPerMinute: z.number().int().positive(),
    tokensPerMinute: z.number().int().positive(),
    requestsPerDay: z.number().int().positive(),
  }),
  /** Set while the AI service itself has refused requests for this model. */
  blockedUntil: z.iso.datetime().nullable(),
});
export type AiRoleUsage = z.infer<typeof aiRoleUsageSchema>;

export const aiUsageSchema = z.object({
  /** False when this server has no AI key; `roles` is then empty. */
  configured: z.boolean(),
  /** When the daily quotas reset (midnight Pacific time). */
  resetsAt: z.iso.datetime(),
  roles: z.array(aiRoleUsageSchema),
});
export type AiUsage = z.infer<typeof aiUsageSchema>;

export const aiUsageResponseSchema = z.object({ data: aiUsageSchema });
export type AiUsageResponse = z.infer<typeof aiUsageResponseSchema>;
