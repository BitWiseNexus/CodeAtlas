import type {
  ConnectableRepositoriesQuery,
  ConnectableRepositoriesResponse,
  ConnectableRepository,
  GithubInstallationsResponse,
} from '@codeatlas/shared';
import { notFound } from '../../lib/errors.js';
import type { GithubModule, GithubRepositoryInfo } from './index.js';

/** Repositories shown per page of an installation's list. */
export const REPOSITORY_PAGE_SIZE = 30;

export interface GithubDiscoveryDependencies {
  github: Pick<GithubModule, 'api' | 'installUrl' | 'recordInstallations' | 'findInstallation'>;
  /**
   * Which of these GitHub repositories the user already connected: GitHub ID → CodeAtlas ID.
   * Also stores the visibility GitHub reported for the connected ones.
   */
  findConnected: (
    userId: string,
    reported: readonly Pick<GithubRepositoryInfo, 'githubRepoId' | 'isPrivate'>[],
  ) => Promise<Map<bigint, string>>;
}

export interface GithubDiscoveryService {
  /** The app installations the user can use, and where to install the app. */
  listInstallations(userId: string): Promise<GithubInstallationsResponse['data']>;
  /**
   * Repositories of one installation that the user could connect. Throws `NOT_FOUND` when
   * the installation is unknown or GitHub says it is not this user's to use.
   */
  listRepositories(
    userId: string,
    installationId: string,
    query: ConnectableRepositoriesQuery,
  ): Promise<ConnectableRepositoriesResponse>;
}

export function createGithubDiscoveryService(
  deps: GithubDiscoveryDependencies,
): GithubDiscoveryService {
  const { github, findConnected } = deps;

  async function toConnectable(
    userId: string,
    repositories: readonly GithubRepositoryInfo[],
  ): Promise<ConnectableRepository[]> {
    const connected = await findConnected(userId, repositories);
    return repositories.map((repository) => ({
      githubRepoId: Number(repository.githubRepoId),
      fullName: repository.fullName,
      isPrivate: repository.isPrivate,
      description: repository.description,
      defaultBranch: repository.defaultBranch,
      htmlUrl: repository.htmlUrl,
      connectedRepositoryId: connected.get(repository.githubRepoId) ?? null,
    }));
  }

  return {
    async listInstallations(userId) {
      const reported = await github.api.listUserInstallations(userId);
      const ids = await github.recordInstallations(reported);

      return {
        installations: reported.flatMap((installation) => {
          const id = ids.get(installation.installationId);
          return id === undefined
            ? []
            : [
                {
                  id,
                  githubInstallationId: Number(installation.installationId),
                  accountLogin: installation.accountLogin,
                  accountType: installation.accountType,
                  repositorySelection: installation.repositorySelection,
                  suspended: installation.suspendedAt !== null,
                  settingsUrl: installation.settingsUrl,
                },
              ];
        }),
        installUrl: github.installUrl,
      };
    },

    async listRepositories(userId, installationId, { q, page }) {
      const installation = await github.findInstallation(installationId);
      if (installation === null) {
        throw notFound('Installation not found');
      }

      if (q === undefined) {
        const result = await github.api.listInstallationRepositories(
          userId,
          installation.installationId,
          { page, perPage: REPOSITORY_PAGE_SIZE },
        );
        if (result === null) {
          throw notFound('Installation not found');
        }
        return {
          data: await toConnectable(userId, result.repositories),
          meta: {
            page,
            pageSize: REPOSITORY_PAGE_SIZE,
            totalCount: result.totalCount,
            hasNextPage: page * REPOSITORY_PAGE_SIZE < result.totalCount,
            incomplete: false,
          },
        };
      }

      // GitHub cannot search this list, so it is read in full (up to a cap) and filtered.
      const result = await github.api.searchInstallationRepositories(
        userId,
        installation.installationId,
        q,
      );
      if (result === null) {
        throw notFound('Installation not found');
      }
      const start = (page - 1) * REPOSITORY_PAGE_SIZE;
      return {
        data: await toConnectable(
          userId,
          result.repositories.slice(start, start + REPOSITORY_PAGE_SIZE),
        ),
        meta: {
          page,
          pageSize: REPOSITORY_PAGE_SIZE,
          totalCount: result.repositories.length,
          hasNextPage: start + REPOSITORY_PAGE_SIZE < result.repositories.length,
          incomplete: result.incomplete,
        },
      };
    },
  };
}
