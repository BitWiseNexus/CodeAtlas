import type { Octokit } from '@octokit/rest';
import { z } from 'zod';
import { githubUnavailable } from '../../lib/errors.js';
import { InstallationNotFoundError } from './appAuth.js';
import type { InstallationRecord } from './installations.js';

/** How long a snapshot download may take in total before it is abandoned. */
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

/** GitHub no longer lets CodeAtlas read the repository, or it is gone. */
export class SourceNotAccessibleError extends Error {
  constructor() {
    super('The repository cannot be read on GitHub');
    this.name = 'SourceNotAccessibleError';
  }
}

/** Which repository to read, and on whose authority. */
export interface RepositorySourceTarget {
  userId: string;
  /** CodeAtlas ID of the installation that grants access; null for a public repository connected by address. */
  installationId: string | null;
  owner: string;
  name: string;
}

/** Read access to one repository's content. Holds a client, never a token. */
export interface RepositorySource {
  /** The commit a branch points at, or `null` if the branch does not exist. */
  getBranchHead(branch: string): Promise<string | null>;
  /**
   * The repository's files at a commit as a gzip-compressed tar stream. The caller must
   * consume or cancel the stream.
   */
  openArchive(commitSha: string): Promise<ReadableStream<Uint8Array>>;
}

export interface RepositorySourceDependencies {
  getUserOctokit: (userId: string) => Promise<Octokit>;
  getInstallationOctokit: (installationId: bigint) => Promise<Octokit>;
  findInstallation: (id: string) => Promise<InstallationRecord | null>;
  fetch: typeof fetch;
}

const requestErrorSchema = z.object({
  status: z.number().int(),
  response: z.object({ headers: z.record(z.string(), z.unknown()) }).optional(),
});

const branchSchema = z.object({
  commit: z.object({ sha: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/) }),
});

/** Hosts GitHub serves repository archives from. */
function isGithubDownloadHost(hostname: string): boolean {
  return (
    hostname === 'codeload.github.com' ||
    hostname.endsWith('.github.com') ||
    hostname.endsWith('.githubusercontent.com')
  );
}

/**
 * Turns a failed GitHub call into one of two outcomes: the repository cannot be read
 * (`SourceNotAccessibleError`), or GitHub is having a problem (`GITHUB_UNAVAILABLE`).
 * The client's own error is dropped because it carries the request and its headers.
 */
function failure(what: string, error: unknown): Error {
  const parsed = requestErrorSchema.safeParse(error);
  if (!parsed.success) {
    return githubUnavailable(new Error(`GitHub request failed (${what}): no response`));
  }
  const { status, response } = parsed.data;
  const headers = response?.headers ?? {};
  const rateLimited =
    status === 429 || headers['x-ratelimit-remaining'] === '0' || 'retry-after' in headers;
  if (!rateLimited && (status === 401 || status === 403 || status === 404)) {
    return new SourceNotAccessibleError();
  }
  return githubUnavailable(new Error(`GitHub request failed (${what}): HTTP ${String(status)}`));
}

export function createRepositorySourceFactory(deps: RepositorySourceDependencies) {
  async function clientFor(target: RepositorySourceTarget): Promise<Octokit> {
    if (target.installationId === null) {
      return deps.getUserOctokit(target.userId);
    }
    const installation = await deps.findInstallation(target.installationId);
    if (installation === null) {
      throw new SourceNotAccessibleError();
    }
    try {
      return await deps.getInstallationOctokit(installation.installationId);
    } catch (error) {
      if (error instanceof InstallationNotFoundError) {
        // The app was uninstalled from the account.
        throw new SourceNotAccessibleError();
      }
      throw error;
    }
  }

  /**
   * Opens a repository for reading: through the app installation that covers it, or with
   * the user's own access when it is a public repository connected by address.
   */
  return async function getRepositorySource(
    target: RepositorySourceTarget,
  ): Promise<RepositorySource> {
    const octokit = await clientFor(target);
    const { owner, name: repo } = target;

    return {
      async getBranchHead(branch) {
        let data: unknown;
        try {
          ({ data } = await octokit.rest.repos.getBranch({ owner, repo, branch }));
        } catch (error) {
          const mapped = failure('branch', error);
          if (!(mapped instanceof SourceNotAccessibleError)) {
            throw mapped;
          }
          // GitHub answers 404 both for a missing branch and for a repository that cannot
          // be seen. Asking for the repository itself tells the two apart.
          try {
            await octokit.rest.repos.get({ owner, repo });
          } catch (repositoryError) {
            throw failure('repository', repositoryError);
          }
          return null;
        }

        const parsed = branchSchema.safeParse(data);
        if (!parsed.success) {
          throw githubUnavailable(new Error('Unexpected response from GitHub for a branch'));
        }
        return parsed.data.commit.sha;
      },

      async openArchive(commitSha) {
        // GitHub answers with a redirect to a download address that is valid for a few
        // minutes. It is requested without following, so that the download itself can be
        // streamed and carries no credentials.
        let location: unknown;
        try {
          const response = await octokit.request('GET /repos/{owner}/{repo}/tarball/{ref}', {
            owner,
            repo,
            ref: commitSha,
            request: { redirect: 'manual' },
          });
          location = (response.headers as Record<string, unknown>)['location'];
        } catch (error) {
          throw failure('archive link', error);
        }

        let url: URL;
        try {
          url = new URL(typeof location === 'string' ? location : '');
        } catch {
          throw githubUnavailable(new Error('GitHub did not return an archive link'));
        }
        if (url.protocol !== 'https:' || !isGithubDownloadHost(url.hostname)) {
          throw githubUnavailable(new Error('GitHub returned an unexpected archive link'));
        }

        // The address itself authorizes the download and must never be logged.
        let download: Response;
        try {
          download = await deps.fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
        } catch {
          throw githubUnavailable(new Error('GitHub archive download failed: no response'));
        }
        if (download.status === 404) {
          await download.body?.cancel();
          throw new SourceNotAccessibleError();
        }
        if (!download.ok || download.body === null) {
          await download.body?.cancel();
          throw githubUnavailable(
            new Error(`GitHub archive download failed: HTTP ${String(download.status)}`),
          );
        }
        return download.body;
      },
    };
  };
}

export type GetRepositorySource = ReturnType<typeof createRepositorySourceFactory>;
