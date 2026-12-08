import { z } from 'zod';

/**
 * The parts of GitHub's webhook payloads that CodeAtlas reads, checked after the signature.
 * Everything else in a payload is ignored and never stored. Event and field names follow
 * docs.github.com ("Webhook events and payloads"), read on 2026-12-08.
 */

const githubId = z.number().int().positive();
/** A full commit SHA. A deleted branch has forty zeros here, which `deleted` also says. */
const commitSha = z.string().regex(/^[0-9a-f]{40}$/);

/** What every event may carry: whose installation and which repository it is about. */
export const deliveryContextSchema = z.object({
  action: z.string().min(1).max(100).optional(),
  installation: z.object({ id: githubId }).optional(),
  repository: z.object({ id: githubId }).optional(),
});

export const pushEventSchema = z.object({
  /** `refs/heads/<branch>` for a branch, `refs/tags/<tag>` for a tag. */
  ref: z.string().min(1).max(1024),
  after: commitSha,
  deleted: z.boolean(),
  repository: z.object({ id: githubId }),
});

export const installationEventSchema = z.object({
  action: z.string().min(1).max(100),
  installation: z.object({ id: githubId }),
});

export const installationRepositoriesEventSchema = z.object({
  action: z.string().min(1).max(100),
  installation: z.object({ id: githubId }),
  repositories_removed: z
    .array(z.object({ id: githubId }))
    .max(10_000)
    .default([]),
});

/** The repository object itself is read by the github module's `parseRepositoryInfo`. */
export const repositoryEventSchema = z.object({
  action: z.string().min(1).max(100),
  repository: z.unknown(),
});

export type DeliveryContext = z.infer<typeof deliveryContextSchema>;
