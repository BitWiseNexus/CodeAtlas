import { z } from 'zod';

/** A GitHub App installation the signed-in user can use. */
export const githubInstallationSchema = z.object({
  /** CodeAtlas ID of the installation; use it in API paths and when connecting. */
  id: z.uuid(),
  /** GitHub's own numeric installation ID. */
  githubInstallationId: z.number().int().positive(),
  /** The user or organization the app is installed on. */
  accountLogin: z.string(),
  /** `User` or `Organization`, as reported by GitHub. */
  accountType: z.string(),
  /** Whether the installation covers every repository of the account or a chosen set. */
  repositorySelection: z.enum(['all', 'selected']),
  suspended: z.boolean(),
  /** GitHub page where the installation's repository access is changed. */
  settingsUrl: z.string().nullable(),
});

export type GithubInstallation = z.infer<typeof githubInstallationSchema>;

export const githubInstallationsResponseSchema = z.object({
  data: z.object({
    installations: z.array(githubInstallationSchema),
    /** GitHub page that installs the app on another account or repository. */
    installUrl: z.string(),
  }),
});

export type GithubInstallationsResponse = z.infer<typeof githubInstallationsResponseSchema>;

/** Query of `GET /github/installations/:installationId/repositories`. */
export const connectableRepositoriesQuerySchema = z.strictObject({
  /** Case-insensitive text to look for in the repository's full name. */
  q: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});

export type ConnectableRepositoriesQuery = z.infer<typeof connectableRepositoriesQuerySchema>;

/** A repository an installation grants access to, which the user could connect. */
export const connectableRepositorySchema = z.object({
  githubRepoId: z.number().int().positive(),
  fullName: z.string(),
  isPrivate: z.boolean(),
  description: z.string().nullable(),
  defaultBranch: z.string(),
  htmlUrl: z.string().nullable(),
  /** Set when the signed-in user has already connected this repository. */
  connectedRepositoryId: z.uuid().nullable(),
});

export type ConnectableRepository = z.infer<typeof connectableRepositorySchema>;

export const connectableRepositoriesResponseSchema = z.object({
  data: z.array(connectableRepositorySchema),
  meta: z.object({
    page: z.number().int().positive(),
    pageSize: z.number().int().positive(),
    /** Repositories in the installation, or matches when `q` was given. */
    totalCount: z.number().int().nonnegative(),
    hasNextPage: z.boolean(),
    /** True when a search could not look at every repository of a very large installation. */
    incomplete: z.boolean(),
  }),
});

export type ConnectableRepositoriesResponse = z.infer<typeof connectableRepositoriesResponseSchema>;
