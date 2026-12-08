import {
  parseGithubRepositoryUrl,
  type ConnectRepositoryBody,
  type IndexRun,
  type Repository,
  type UpdateRepositoryBody,
} from '@codeatlas/shared';
import { Prisma, type Repository as RepositoryRecord } from '../../generated/prisma/client.js';
import { recordActivity } from '../../lib/activity.js';
import type { Db } from '../../lib/db.js';
import { conflict, notFound, validationError } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { GithubModule, GithubRepositoryInfo } from '../github/index.js';
import type { IndexingService } from '../indexing/service.js';

export type { RepositoryRecord };

/** Same wording whether the repository is missing or merely not visible to this user. */
const NOT_ACCESSIBLE = 'Repository not found, or you do not have access to it';

function toResponse(
  record: RepositoryRecord,
  latestRun: IndexRun | null,
  lastPushAt: Date | null,
): Repository {
  return {
    id: record.id,
    fullName: record.fullName,
    isPrivate: record.isPrivate,
    description: record.description,
    primaryLanguage: record.primaryLanguage,
    defaultBranch: record.defaultBranch,
    trackedBranch: record.trackedBranch,
    status: record.status,
    indexedCommitSha: record.indexedCommitSha,
    lastIndexedAt: record.lastIndexedAt?.toISOString() ?? null,
    fileCount: record.fileCount,
    symbolCount: record.symbolCount,
    chunkCount: record.chunkCount,
    aiProcessingAcknowledged: record.aiProcessingAckAt !== null,
    htmlUrl: record.htmlUrl,
    createdAt: record.createdAt.toISOString(),
    lastPushAt: lastPushAt?.toISOString() ?? null,
    accessRevokedAt:
      record.status === 'access_revoked' ? (record.accessRevokedAt?.toISOString() ?? null) : null,
    latestRun,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export interface RepositoriesServiceDependencies {
  db: Db;
  logger: Logger;
  github: Pick<GithubModule, 'api' | 'findInstallation'>;
  indexing: Pick<IndexingService, 'startRun' | 'latestRuns'>;
}

export interface RepositoriesService {
  /** The user's connected repositories, newest first. */
  list(userId: string): Promise<Repository[]>;
  /**
   * Connects a repository for the user after GitHub confirms, with the user's own token,
   * that the user can read it, and starts its first index run. Throws `NOT_FOUND` when it cannot be seen, `CONFLICT` when
   * the user already connected it, and `VALIDATION_ERROR` for an unusable branch or a
   * private repository named by URL.
   */
  connect(userId: string, body: ConnectRepositoryBody): Promise<Repository>;
  /** The repository with this ID if, and only if, it belongs to the user. */
  findOwned(userId: string, repositoryId: string): Promise<RepositoryRecord | null>;
  update(repository: RepositoryRecord, body: UpdateRepositoryBody): Promise<Repository>;
  /** Disconnects the repository and deletes everything stored for it. */
  remove(repository: RepositoryRecord): Promise<void>;
  /**
   * Which of these GitHub repositories the user has connected: GitHub ID → CodeAtlas ID.
   * The visibility GitHub reported is stored for the connected ones whose visibility changed.
   */
  findConnected(
    userId: string,
    reported: readonly Pick<GithubRepositoryInfo, 'githubRepoId' | 'isPrivate'>[],
  ): Promise<Map<bigint, string>>;
  /** The repository as the API returns it, with its most recent index run. */
  toResponse(record: RepositoryRecord): Promise<Repository>;
}

export function createRepositoriesService(
  deps: RepositoriesServiceDependencies,
): RepositoriesService {
  const { db, logger, github, indexing } = deps;

  /** Asks GitHub for the repository the request names, as the user is allowed to see it. */
  async function resolve(
    userId: string,
    body: ConnectRepositoryBody,
  ): Promise<{ info: GithubRepositoryInfo; installationId: string | null }> {
    if (body.installationId !== undefined && body.githubRepoId !== undefined) {
      const installation = await github.findInstallation(body.installationId);
      if (installation === null) {
        throw notFound(NOT_ACCESSIBLE);
      }
      // GitHub lists only repositories that the installation grants and this user can
      // reach, so finding it there is the access check.
      const info = await github.api.findInstallationRepository(
        userId,
        installation.installationId,
        BigInt(body.githubRepoId),
      );
      if (info === null) {
        throw notFound(NOT_ACCESSIBLE);
      }
      return { info, installationId: installation.id };
    }

    const parsed = body.url === undefined ? null : parseGithubRepositoryUrl(body.url);
    if (parsed === null) {
      // The request schema guarantees one of the two forms; this is unreachable through HTTP.
      throw validationError([{ path: 'body.url', message: 'Required' }]);
    }
    const info = await github.api.getRepository(userId, parsed.owner, parsed.name);
    if (info === null) {
      throw notFound(NOT_ACCESSIBLE);
    }
    if (info.isPrivate) {
      // The user can evidently see it, so saying it is private reveals nothing new.
      throw validationError([
        {
          path: 'body.url',
          message:
            'This repository is private. Connect it from the list of repositories of your GitHub App installation instead.',
        },
      ]);
    }
    return { info, installationId: null };
  }

  async function requireBranch(
    userId: string,
    owner: string,
    name: string,
    branch: string,
  ): Promise<void> {
    if (!(await github.api.branchExists(userId, owner, name, branch))) {
      throw validationError([
        { path: 'body.trackedBranch', message: 'No such branch in this repository' },
      ]);
    }
  }

  /** When each repository last had a push reported by GitHub, from its own activity feed. */
  async function lastPushes(repositoryIds: readonly string[]): Promise<Map<string, Date>> {
    if (repositoryIds.length === 0) {
      return new Map();
    }
    const rows = await db.activityEvent.groupBy({
      by: ['repositoryId'],
      where: { repositoryId: { in: [...repositoryIds] }, type: 'push.received' },
      _max: { createdAt: true },
    });
    const pushes = new Map<string, Date>();
    for (const row of rows) {
      if (row._max.createdAt !== null) {
        pushes.set(row.repositoryId, row._max.createdAt);
      }
    }
    return pushes;
  }

  async function responses(records: readonly RepositoryRecord[]): Promise<Repository[]> {
    const ids = records.map((record) => record.id);
    const [runs, pushes] = await Promise.all([indexing.latestRuns(ids), lastPushes(ids)]);
    return records.map((record) =>
      toResponse(record, runs.get(record.id) ?? null, pushes.get(record.id) ?? null),
    );
  }

  async function withLatestRun(record: RepositoryRecord): Promise<Repository> {
    const [runs, pushes] = await Promise.all([
      indexing.latestRuns([record.id]),
      lastPushes([record.id]),
    ]);
    return toResponse(record, runs.get(record.id) ?? null, pushes.get(record.id) ?? null);
  }

  return {
    toResponse: withLatestRun,

    async list(userId) {
      const records = await db.repository.findMany({
        where: { userId },
        // IDs are UUIDv7, so this is newest first with a stable order.
        orderBy: { id: 'desc' },
      });
      return responses(records);
    },

    async connect(userId, body) {
      const { info, installationId } = await resolve(userId, body);

      const existing = await db.repository.findUnique({
        where: { userId_githubRepoId: { userId, githubRepoId: info.githubRepoId } },
        select: { id: true },
      });
      if (existing !== null) {
        throw conflict('This repository is already connected');
      }

      const trackedBranch = body.trackedBranch ?? info.defaultBranch;
      if (trackedBranch !== info.defaultBranch) {
        await requireBranch(userId, info.owner, info.name, trackedBranch);
      }

      const now = new Date();
      let record: RepositoryRecord;
      try {
        record = await db.$transaction(async (tx) => {
          const created = await tx.repository.create({
            data: {
              userId,
              installationId,
              githubRepoId: info.githubRepoId,
              owner: info.owner,
              name: info.name,
              fullName: info.fullName,
              isPrivate: info.isPrivate,
              defaultBranch: info.defaultBranch,
              trackedBranch,
              description: info.description,
              primaryLanguage: info.primaryLanguage,
              htmlUrl: info.htmlUrl,
              aiProcessingAckAt: body.aiProcessingAcknowledged === true ? now : null,
              accessCheckedAt: now,
            },
          });
          await recordActivity(tx, {
            repositoryId: created.id,
            userId,
            type: 'repository.connected',
            data: { via: installationId === null ? 'url' : 'installation' },
          });
          return created;
        });
      } catch (error) {
        // Two identical requests at once: the unique index lets only one through.
        if (isUniqueViolation(error)) {
          throw conflict('This repository is already connected');
        }
        throw error;
      }

      logger.info(
        { userId, repositoryId: record.id, via: installationId === null ? 'url' : 'installation' },
        'repository connected',
      );

      // Indexing starts right away. If the queue cannot be reached the repository is
      // connected all the same, and the run shows as failed with a way to retry.
      const { run } = await indexing.startRun(record, 'initial');
      return toResponse(record, run, null);
    },

    findOwned(userId, repositoryId) {
      // Ownership is part of the lookup itself, so a repository of another user is
      // indistinguishable from one that does not exist.
      return db.repository.findFirst({ where: { id: repositoryId, userId } });
    },

    async update(repository, body) {
      const data: Prisma.RepositoryUpdateInput = {};

      if (body.trackedBranch !== undefined && body.trackedBranch !== repository.trackedBranch) {
        await requireBranch(
          repository.userId,
          repository.owner,
          repository.name,
          body.trackedBranch,
        );
        data.trackedBranch = body.trackedBranch;
      }
      if (body.aiProcessingAcknowledged === true && repository.aiProcessingAckAt === null) {
        data.aiProcessingAckAt = new Date();
      }
      if (body.aiProcessingAcknowledged === false) {
        data.aiProcessingAckAt = null;
      }

      const record = await db.repository.update({ where: { id: repository.id }, data });
      return withLatestRun(record);
    },

    async remove(repository) {
      // Derived data hangs off this row with ON DELETE CASCADE.
      await db.repository.deleteMany({ where: { id: repository.id, userId: repository.userId } });
      logger.info(
        { userId: repository.userId, repositoryId: repository.id },
        'repository disconnected',
      );
    },

    async findConnected(userId, reported) {
      if (reported.length === 0) {
        return new Map();
      }
      const visibility = new Map(reported.map((info) => [info.githubRepoId, info.isPrivate]));
      const rows = await db.repository.findMany({
        where: { userId, githubRepoId: { in: [...visibility.keys()] } },
        select: { id: true, githubRepoId: true, isPrivate: true },
      });

      // GitHub has just said what each one is; a repository made private since it was
      // connected needs the AI acknowledgement before its code is sent to Gemini.
      for (const row of rows) {
        const isPrivate = visibility.get(row.githubRepoId);
        if (isPrivate !== undefined && isPrivate !== row.isPrivate) {
          await db.repository.update({ where: { id: row.id }, data: { isPrivate } });
          logger.info({ repositoryId: row.id, isPrivate }, 'repository visibility changed');
        }
      }
      return new Map(rows.map((row) => [row.githubRepoId, row.id]));
    },
  };
}
