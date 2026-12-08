import type { Octokit } from '@octokit/rest';
import { z } from 'zod';
import { githubReauthRequired, githubUnavailable } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';

/**
 * The GitHub REST calls CodeAtlas makes on behalf of a user, with responses validated and
 * failures mapped to application errors. Endpoints verified against docs.github.com on
 * 2026-12-06:
 * - `GET /user/installations` and `GET /user/installations/{id}/repositories` list what the
 *   signed-in user "has explicit permission (:read, :write, or :admin) to access"; both
 *   page with `per_page` (max 100) and `page`, and neither can search.
 * - `GET /repos/{owner}/{repo}` and `GET /repos/{owner}/{repo}/branches/{branch}`.
 */
const GITHUB_PAGE_SIZE = 100;
/** Upper bound on pages read when looking through an installation (2,000 repositories). */
const MAX_SCAN_PAGES = 20;
const MAX_INSTALLATION_PAGES = 5;
const MAX_DESCRIPTION_LENGTH = 1000;

/** A GitHub App installation as GitHub reports it to a user. */
export interface GithubInstallationInfo {
  installationId: bigint;
  accountLogin: string;
  accountType: string;
  accountGithubId: bigint;
  repositorySelection: 'all' | 'selected';
  suspendedAt: Date | null;
  /** GitHub page where the installation is configured. */
  settingsUrl: string | null;
}

/** The parts of a GitHub repository CodeAtlas keeps. */
export interface GithubRepositoryInfo {
  githubRepoId: bigint;
  owner: string;
  name: string;
  fullName: string;
  isPrivate: boolean;
  description: string | null;
  defaultBranch: string;
  primaryLanguage: string | null;
  htmlUrl: string | null;
}

const accountSchema = z.object({
  login: z.string().min(1).max(100),
  id: z.number().int().positive(),
  type: z.string().min(1).max(50),
});

const installationSchema = z.object({
  id: z.number().int().positive(),
  // An installation on an enterprise has an account without a login; those are skipped.
  account: z.unknown(),
  repository_selection: z.enum(['all', 'selected']),
  suspended_at: z.iso.datetime({ offset: true }).nullish(),
  html_url: z.string().max(2000).nullish(),
});

const installationsPageSchema = z.object({
  total_count: z.number().int().nonnegative(),
  installations: z.array(installationSchema),
});

const repositorySchema = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1).max(200),
  full_name: z.string().min(3).max(400),
  owner: z.object({ login: z.string().min(1).max(100) }),
  private: z.boolean(),
  description: z.string().nullish(),
  default_branch: z.string().min(1).max(255),
  language: z.string().max(100).nullish(),
  html_url: z.string().max(2000).nullish(),
});

const repositoriesPageSchema = z.object({
  total_count: z.number().int().nonnegative(),
  repositories: z.array(repositorySchema),
});

/** What Octokit throws for an HTTP error answer, as far as this module relies on it. */
const requestErrorSchema = z.object({
  status: z.number().int(),
  response: z.object({ headers: z.record(z.string(), z.unknown()) }).optional(),
});

/** Only links to github.com over HTTPS are kept; they are shown to users as links. */
function githubUrl(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'github.com' ? url.toString() : null;
  } catch {
    return null;
  }
}

function toRepositoryInfo(raw: z.infer<typeof repositorySchema>): GithubRepositoryInfo {
  return {
    githubRepoId: BigInt(raw.id),
    owner: raw.owner.login,
    name: raw.name,
    fullName: raw.full_name,
    isPrivate: raw.private,
    description: raw.description ? raw.description.slice(0, MAX_DESCRIPTION_LENGTH) : null,
    defaultBranch: raw.default_branch,
    primaryLanguage: raw.language ?? null,
    htmlUrl: githubUrl(raw.html_url),
  };
}

/**
 * Reads a repository object as GitHub sends it, in a REST answer or in a webhook payload,
 * keeping only what CodeAtlas stores. `null` when it does not have the expected shape.
 */
export function parseRepositoryInfo(raw: unknown): GithubRepositoryInfo | null {
  const parsed = repositorySchema.safeParse(raw);
  return parsed.success ? toRepositoryInfo(parsed.data) : null;
}

export interface RepositoryPage {
  /** Repositories the user can reach through the installation, across all pages. */
  totalCount: number;
  repositories: GithubRepositoryInfo[];
}

export interface GithubApi {
  /** Installations of the app that the user can use. */
  listUserInstallations(userId: string): Promise<GithubInstallationInfo[]>;
  /**
   * One page of the repositories an installation grants that the user can also reach.
   * `null` when the installation does not exist or is not the user's to use.
   */
  listInstallationRepositories(
    userId: string,
    installationId: bigint,
    page: { page: number; perPage: number },
  ): Promise<RepositoryPage | null>;
  /**
   * Repositories of an installation whose full name contains `text`, ignoring case.
   * `incomplete` is true when the installation has more repositories than are looked at.
   * `null` when the installation does not exist or is not the user's to use.
   */
  searchInstallationRepositories(
    userId: string,
    installationId: bigint,
    text: string,
  ): Promise<{ repositories: GithubRepositoryInfo[]; incomplete: boolean } | null>;
  /**
   * The repository with this GitHub ID, if the installation grants it and the user can
   * reach it. This is the access check for connecting through an installation.
   */
  findInstallationRepository(
    userId: string,
    installationId: bigint,
    githubRepoId: bigint,
  ): Promise<GithubRepositoryInfo | null>;
  /** A repository by name, as the user sees it. `null` if it is missing or not visible. */
  getRepository(userId: string, owner: string, name: string): Promise<GithubRepositoryInfo | null>;
  branchExists(userId: string, owner: string, name: string, branch: string): Promise<boolean>;
}

export interface GithubApiDependencies {
  getUserOctokit: (userId: string) => Promise<Octokit>;
  logger: Logger;
}

export function createGithubApi(deps: GithubApiDependencies): GithubApi {
  const { getUserOctokit, logger } = deps;

  /**
   * Runs one GitHub request. Returns `null` when GitHub says the thing does not exist or
   * may not be seen (it answers `404` for both, and `403` for some permission cases).
   *
   * The error GitHub's client throws is never passed on: it carries the request and the
   * response, which do not belong in logs. Only the status code is kept.
   */
  async function attempt<T>(what: string, request: () => Promise<T>): Promise<T | null> {
    try {
      return await request();
    } catch (error) {
      const parsed = requestErrorSchema.safeParse(error);
      if (!parsed.success) {
        // No HTTP answer at all: a network failure or a timeout.
        throw githubUnavailable(new Error(`GitHub request failed (${what}): no response`));
      }

      const { status, response } = parsed.data;
      if (status === 404) {
        return null;
      }
      if (status === 401) {
        // The user's token was revoked on GitHub; only signing in again replaces it.
        throw githubReauthRequired();
      }
      const rateLimited =
        status === 429 ||
        response?.headers['x-ratelimit-remaining'] === '0' ||
        response?.headers['retry-after'] !== undefined;
      if (status === 403 && !rateLimited) {
        return null;
      }
      if (rateLimited) {
        logger.warn({ what }, 'GitHub rate limit reached');
      }
      throw githubUnavailable(new Error(`GitHub request failed (${what}): HTTP ${String(status)}`));
    }
  }

  function unexpected(what: string): Error {
    return githubUnavailable(new Error(`Unexpected response from GitHub (${what})`));
  }

  async function repositoryPage(
    octokit: Octokit,
    installationId: bigint,
    page: number,
    perPage: number,
  ): Promise<RepositoryPage | null> {
    const response = await attempt('list installation repositories', () =>
      octokit.rest.apps.listInstallationReposForAuthenticatedUser({
        installation_id: Number(installationId),
        per_page: perPage,
        page,
      }),
    );
    if (response === null) {
      return null;
    }
    const parsed = repositoriesPageSchema.safeParse(response.data);
    if (!parsed.success) {
      throw unexpected('list installation repositories');
    }
    return {
      totalCount: parsed.data.total_count,
      repositories: parsed.data.repositories.map(toRepositoryInfo),
    };
  }

  /**
   * Reads an installation's repositories page by page, calling `visit` for each page until
   * it returns `true` or the pages run out. `complete` is false if the scan stopped at
   * `MAX_SCAN_PAGES` with repositories left unread. `null`: installation not accessible.
   */
  async function scan(
    userId: string,
    installationId: bigint,
    visit: (repositories: GithubRepositoryInfo[]) => boolean,
  ): Promise<{ complete: boolean } | null> {
    const octokit = await getUserOctokit(userId);

    for (let page = 1; page <= MAX_SCAN_PAGES; page += 1) {
      const result = await repositoryPage(octokit, installationId, page, GITHUB_PAGE_SIZE);
      if (result === null) {
        return null;
      }
      if (visit(result.repositories)) {
        return { complete: true };
      }
      if (
        result.repositories.length < GITHUB_PAGE_SIZE ||
        page * GITHUB_PAGE_SIZE >= result.totalCount
      ) {
        return { complete: true };
      }
    }
    return { complete: false };
  }

  return {
    async listUserInstallations(userId) {
      const octokit = await getUserOctokit(userId);
      const installations: GithubInstallationInfo[] = [];

      for (let page = 1; page <= MAX_INSTALLATION_PAGES; page += 1) {
        const response = await attempt('list installations', () =>
          octokit.rest.apps.listInstallationsForAuthenticatedUser({
            per_page: GITHUB_PAGE_SIZE,
            page,
          }),
        );
        if (response === null) {
          break;
        }
        const parsed = installationsPageSchema.safeParse(response.data);
        if (!parsed.success) {
          throw unexpected('list installations');
        }

        for (const raw of parsed.data.installations) {
          const account = accountSchema.safeParse(raw.account);
          if (!account.success) {
            continue;
          }
          installations.push({
            installationId: BigInt(raw.id),
            accountLogin: account.data.login,
            accountType: account.data.type,
            accountGithubId: BigInt(account.data.id),
            repositorySelection: raw.repository_selection,
            suspendedAt: raw.suspended_at ? new Date(raw.suspended_at) : null,
            settingsUrl: githubUrl(raw.html_url),
          });
        }

        if (
          parsed.data.installations.length < GITHUB_PAGE_SIZE ||
          page * GITHUB_PAGE_SIZE >= parsed.data.total_count
        ) {
          break;
        }
      }
      return installations;
    },

    async listInstallationRepositories(userId, installationId, { page, perPage }) {
      const octokit = await getUserOctokit(userId);
      return repositoryPage(octokit, installationId, page, perPage);
    },

    async searchInstallationRepositories(userId, installationId, text) {
      const needle = text.toLowerCase();
      const repositories: GithubRepositoryInfo[] = [];

      const result = await scan(userId, installationId, (page) => {
        repositories.push(
          ...page.filter((repository) => repository.fullName.toLowerCase().includes(needle)),
        );
        return false;
      });
      return result === null ? null : { repositories, incomplete: !result.complete };
    },

    async findInstallationRepository(userId, installationId, githubRepoId) {
      let found: GithubRepositoryInfo | null = null;

      await scan(userId, installationId, (page) => {
        found = page.find((repository) => repository.githubRepoId === githubRepoId) ?? null;
        return found !== null;
      });
      return found;
    },

    async getRepository(userId, owner, name) {
      const octokit = await getUserOctokit(userId);
      const response = await attempt('get repository', () =>
        octokit.rest.repos.get({ owner, repo: name }),
      );
      if (response === null) {
        return null;
      }
      const parsed = repositorySchema.safeParse(response.data);
      if (!parsed.success) {
        throw unexpected('get repository');
      }
      return toRepositoryInfo(parsed.data);
    },

    async branchExists(userId, owner, name, branch) {
      const octokit = await getUserOctokit(userId);
      const response = await attempt('get branch', () =>
        octokit.rest.repos.getBranch({ owner, repo: name, branch }),
      );
      return response !== null;
    },
  };
}
