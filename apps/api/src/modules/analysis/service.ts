import type {
  AnalysisRun,
  AnalysisRunsQuery,
  Artifact,
  ArtifactsQuery,
  ArtifactSummary,
  StartAnalysisBody,
} from '@codeatlas/shared';
import {
  Prisma,
  type AiArtifact as ArtifactRecord,
  type Repository as RepositoryRecord,
} from '../../generated/prisma/client.js';
import type { AnalysisQueue } from '../../jobs/queues.js';
import type { Db } from '../../lib/db.js';
import { AppError, conflict, serviceUnavailable, unsupported } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import {
  ANALYSIS_RUNS_KEPT_PER_REPOSITORY,
  failAnalysisRun,
  scopeOf,
  toAnalysisRunResponse,
} from './runs.js';

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export interface AnalysisServiceDependencies {
  db: Db;
  logger: Logger;
  queue: Pick<AnalysisQueue, 'enqueue'>;
  /**
   * Asks GitHub whether the owner can still read the repository, revoking it if not
   * (`SECURITY.md` §4), and returns the record with the visibility GitHub reports.
   */
  verifyAccess: (repository: RepositoryRecord) => Promise<RepositoryRecord>;
}

export interface AnalysisService {
  /**
   * Starts an analysis and hands it to the worker. If the same analysis of the same
   * directory is already queued or running, that run is returned and `started` is false.
   */
  start(
    repository: RepositoryRecord,
    userId: string,
    body: StartAnalysisBody,
  ): Promise<{ run: AnalysisRun; started: boolean }>;
  /** A page of the repository's analysis runs, newest first. */
  listRuns(
    repositoryId: string,
    query: AnalysisRunsQuery,
  ): Promise<{ runs: AnalysisRun[]; nextCursor: string | null }>;
  /** One run of the repository, or `null` if it has no such run. */
  getRun(repositoryId: string, runId: string): Promise<AnalysisRun | null>;
  /** The repository's artifacts, without their content, newest first. */
  listArtifacts(repository: RepositoryRecord, query: ArtifactsQuery): Promise<ArtifactSummary[]>;
  /** One artifact of the repository with its content, or `null` if it has no such artifact. */
  getArtifact(repository: RepositoryRecord, artifactId: string): Promise<Artifact | null>;
}

/** An artifact is stale once the repository has been indexed at another commit. */
function toSummary(
  record: Omit<ArtifactRecord, 'content' | 'data'>,
  repository: RepositoryRecord,
): ArtifactSummary {
  return {
    id: record.id,
    type: record.type,
    scopeKey: record.scopeKey,
    title: record.title,
    format: record.format === 'markdown' || record.format === 'json' ? record.format : 'mermaid',
    status: record.status,
    stale: record.commitSha !== repository.indexedCommitSha,
    commitSha: record.commitSha,
    model: record.model,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

export function createAnalysisService(deps: AnalysisServiceDependencies): AnalysisService {
  const { db, logger, queue, verifyAccess } = deps;

  /** Deletes finished runs beyond the newest `ANALYSIS_RUNS_KEPT_PER_REPOSITORY`. */
  async function pruneRuns(repositoryId: string): Promise<void> {
    const surplus = await db.analysisRun.findMany({
      where: { repositoryId, status: { notIn: ['queued', 'running'] } },
      orderBy: { id: 'desc' },
      skip: ANALYSIS_RUNS_KEPT_PER_REPOSITORY,
      select: { id: true },
    });
    if (surplus.length > 0) {
      await db.analysisRun.deleteMany({ where: { id: { in: surplus.map((run) => run.id) } } });
    }
  }

  /** The artifact each run produced, for the runs that produced one. */
  async function artifactsOf(runIds: readonly string[]): Promise<Map<string, string>> {
    if (runIds.length === 0) {
      return new Map();
    }
    const rows = await db.aiArtifact.findMany({
      where: { analysisRunId: { in: [...runIds] } },
      select: { id: true, analysisRunId: true },
    });
    return new Map(
      rows.flatMap((row) => (row.analysisRunId === null ? [] : [[row.analysisRunId, row.id]])),
    );
  }

  return {
    async start(loaded, userId, body) {
      if (body.type !== 'architecture') {
        throw unsupported('Only the architecture analysis is available so far.');
      }
      // GitHub is the source of truth for access, as for an index run started by hand.
      const repository = await verifyAccess(loaded);
      if (repository.indexedCommitSha === null) {
        throw new AppError(
          'REPOSITORY_NOT_READY',
          409,
          'This repository has not been indexed yet.',
        );
      }
      const pathPrefix = body.scope?.pathPrefix ?? '';

      let record;
      try {
        record = await db.analysisRun.create({
          data: {
            repositoryId: repository.id,
            requestedBy: userId,
            type: body.type,
            scope: pathPrefix === '' ? Prisma.DbNull : { pathPrefix },
          },
        });
      } catch (error) {
        if (!isUniqueViolation(error)) {
          throw error;
        }
        // The database allows one active run of a type per repository.
        const active = await db.analysisRun.findFirst({
          where: {
            repositoryId: repository.id,
            type: body.type,
            status: { in: ['queued', 'running'] },
          },
          orderBy: { id: 'desc' },
        });
        if (active === null) {
          throw serviceUnavailable('The repository is busy; try again in a moment', error);
        }
        if ((scopeOf(active)?.pathPrefix ?? '') !== pathPrefix) {
          throw conflict(
            'Another architecture diagram of this repository is being drawn. Try again when it has finished.',
          );
        }
        return { run: toAnalysisRunResponse(active), started: false };
      }

      try {
        await queue.enqueue({ runId: record.id, repositoryId: repository.id });
      } catch (error) {
        logger.warn(
          { runId: record.id, reason: error instanceof Error ? error.message : 'unknown' },
          'could not enqueue the analysis run',
        );
        await failAnalysisRun(db, record.id, 'QUEUE_UNAVAILABLE');
        throw serviceUnavailable('Analyses are temporarily unavailable', error);
      }

      await pruneRuns(repository.id).catch((error: unknown) => {
        logger.warn(
          { reason: error instanceof Error ? error.message : 'unknown' },
          'could not prune old analysis runs',
        );
      });
      logger.info(
        { runId: record.id, repositoryId: repository.id, type: record.type },
        'analysis run queued',
      );
      return { run: toAnalysisRunResponse(record), started: true };
    },

    async listRuns(repositoryId, { type, limit, cursor }) {
      // IDs are UUIDv7, so ordering by ID is ordering by creation time.
      const rows = await db.analysisRun.findMany({
        where: {
          repositoryId,
          ...(type === undefined ? {} : { type }),
          ...(cursor === undefined ? {} : { id: { lt: cursor } }),
        },
        orderBy: { id: 'desc' },
        take: limit + 1,
      });
      const page = rows.slice(0, limit);
      const artifacts = await artifactsOf(page.map((run) => run.id));
      const last = page[page.length - 1];
      return {
        runs: page.map((run) => toAnalysisRunResponse(run, artifacts.get(run.id) ?? null)),
        nextCursor: rows.length > limit && last !== undefined ? last.id : null,
      };
    },

    async getRun(repositoryId, runId) {
      const record = await db.analysisRun.findFirst({ where: { id: runId, repositoryId } });
      if (record === null) {
        return null;
      }
      const artifacts = await artifactsOf([record.id]);
      return toAnalysisRunResponse(record, artifacts.get(record.id) ?? null);
    },

    async listArtifacts(repository, { type, scopeKey }) {
      const rows = await db.aiArtifact.findMany({
        where: {
          repositoryId: repository.id,
          ...(type === undefined ? {} : { type }),
          ...(scopeKey === undefined ? {} : { scopeKey }),
        },
        // The content can be long; a list does not need it.
        omit: { content: true, data: true },
        orderBy: { updatedAt: 'desc' },
      });
      return rows.map((row) => toSummary(row, repository));
    },

    async getArtifact(repository, artifactId) {
      const record = await db.aiArtifact.findFirst({
        where: { id: artifactId, repositoryId: repository.id },
      });
      if (record === null) {
        return null;
      }
      return { ...toSummary(record, repository), content: record.content, data: record.data };
    },
  };
}
