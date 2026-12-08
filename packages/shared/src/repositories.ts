import { z } from 'zod';
import { indexRunSchema } from './indexing.js';

export const repositoryStatusSchema = z.enum([
  /** Connected; nothing indexed yet. */
  'pending',
  'indexing',
  'ready',
  'failed',
  /** GitHub no longer lets the user or the app read it. */
  'access_revoked',
  'deleting',
]);

export type RepositoryStatus = z.infer<typeof repositoryStatusSchema>;

/**
 * Days a repository's index and chats are kept after access to it is lost, in case the app
 * was uninstalled by mistake. The repository itself and its run history stay.
 */
export const REVOKED_REPOSITORY_GRACE_DAYS = 7;

/** A repository connected by the signed-in user. */
export const repositorySchema = z.object({
  id: z.uuid(),
  fullName: z.string(),
  isPrivate: z.boolean(),
  description: z.string().nullable(),
  primaryLanguage: z.string().nullable(),
  defaultBranch: z.string(),
  /** The branch CodeAtlas indexes. */
  trackedBranch: z.string(),
  status: repositoryStatusSchema,
  indexedCommitSha: z.string().nullable(),
  lastIndexedAt: z.iso.datetime().nullable(),
  fileCount: z.number().int().nonnegative(),
  symbolCount: z.number().int().nonnegative(),
  chunkCount: z.number().int().nonnegative(),
  /** Whether the user accepted that this repository's code may be sent to the AI provider. */
  aiProcessingAcknowledged: z.boolean(),
  htmlUrl: z.string().nullable(),
  createdAt: z.iso.datetime(),
  /** When GitHub last reported a push to the tracked branch; null if none is on record. */
  lastPushAt: z.iso.datetime().nullable(),
  /** When access was found to be lost; set only while `status` is `access_revoked`. */
  accessRevokedAt: z.iso.datetime().nullable(),
  /** The most recent index run, whatever its outcome; null before the first one. */
  latestRun: indexRunSchema.nullable(),
});

export type Repository = z.infer<typeof repositorySchema>;

export const repositoryResponseSchema = z.object({ data: repositorySchema });
export type RepositoryResponse = z.infer<typeof repositoryResponseSchema>;

export const repositoriesResponseSchema = z.object({ data: z.array(repositorySchema) });
export type RepositoriesResponse = z.infer<typeof repositoriesResponseSchema>;

const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPOSITORY_NAME_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
/** `https://github.com/owner/name`, optionally without the scheme and with more after the name. */
const WEB_ADDRESS_PATTERN =
  /^(?:https:\/\/)?(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+)(?:[/?#].*)?$/i;
/** The short form `owner/name`. */
const SHORT_FORM_PATTERN = /^([^/?#]+)\/([^/?#]+)$/;

/**
 * Reads the owner and name out of what a user pastes to identify a GitHub repository:
 * `https://github.com/owner/name`, the same with `.git`, a trailing slash or a deeper page
 * such as `/tree/main`, `github.com/owner/name`, or the short form `owner/name`.
 * Returns `null` for anything else, including other hosts and plain `http:`.
 */
export function parseGithubRepositoryUrl(value: string): { owner: string; name: string } | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 300 || /\s/.test(trimmed)) {
    return null;
  }

  const match = WEB_ADDRESS_PATTERN.exec(trimmed) ?? SHORT_FORM_PATTERN.exec(trimmed);
  const owner = match?.[1];
  const rawName = match?.[2];
  if (owner === undefined || rawName === undefined) {
    return null;
  }
  const name = rawName.endsWith('.git') ? rawName.slice(0, -'.git'.length) : rawName;

  if (!OWNER_PATTERN.test(owner) || !REPOSITORY_NAME_PATTERN.test(name)) {
    return null;
  }
  if (name === '.' || name === '..') {
    return null;
  }
  return { owner, name };
}

/** ASCII control characters, which never belong in a branch name. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** A git branch name. Whether the branch exists is checked against GitHub by the API. */
export const branchNameSchema = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (value) => !hasControlCharacter(value) && value.trim() === value && !value.includes('..'),
    'must be a valid branch name',
  );

/**
 * Body of `POST /repositories`. A repository is named either by an installation and its
 * GitHub ID (any repository the installation grants) or by `url` (public repositories).
 */
export const connectRepositoryBodySchema = z
  .strictObject({
    installationId: z.uuid().optional(),
    githubRepoId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    url: z
      .string()
      .max(300)
      .refine(
        (value) => parseGithubRepositoryUrl(value) !== null,
        'must be a GitHub repository address such as https://github.com/owner/name',
      )
      .optional(),
    /** Defaults to the repository's default branch. */
    trackedBranch: branchNameSchema.optional(),
    aiProcessingAcknowledged: z.boolean().optional(),
  })
  .superRefine((body, context) => {
    const byInstallation = body.installationId !== undefined || body.githubRepoId !== undefined;
    const byUrl = body.url !== undefined;

    if (byInstallation === byUrl) {
      context.addIssue({
        code: 'custom',
        message: 'Provide either installationId with githubRepoId, or url',
      });
      return;
    }
    if (byInstallation && body.installationId === undefined) {
      context.addIssue({ code: 'custom', path: ['installationId'], message: 'Required' });
    }
    if (byInstallation && body.githubRepoId === undefined) {
      context.addIssue({ code: 'custom', path: ['githubRepoId'], message: 'Required' });
    }
  });

export type ConnectRepositoryBody = z.infer<typeof connectRepositoryBodySchema>;

/** Body of `PATCH /repositories/:repositoryId`. At least one field is required. */
export const updateRepositoryBodySchema = z
  .strictObject({
    trackedBranch: branchNameSchema.optional(),
    aiProcessingAcknowledged: z.boolean().optional(),
  })
  .refine(
    (body) => body.trackedBranch !== undefined || body.aiProcessingAcknowledged !== undefined,
    'Provide at least one field to change',
  );

export type UpdateRepositoryBody = z.infer<typeof updateRepositoryBodySchema>;
