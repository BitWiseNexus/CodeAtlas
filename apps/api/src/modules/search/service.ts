import { createHash } from 'node:crypto';
import type { SearchBody, SearchResult, SemanticStatus } from '@codeatlas/shared';
import { z } from 'zod';
import { AiQuotaError, codeQueryText, type Ai } from '../../ai/index.js';
import { allowsAiProcessing } from '../../ai/consent.js';
import type { Repository } from '../../generated/prisma/client.js';
import type { Db } from '../../lib/db.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { Redis } from '../../lib/redis.js';
import { countEmbedded, countPending, nearestChunks } from '../embeddings/store.js';
import { fuse, type FusedResult, type RankedList } from './fusion.js';
import { extractIdentifiers } from './identifiers.js';
import { lexicalChunks, scopeFilter, symbolChunks } from './queries.js';
import { buildSnippet, snippetTerms } from './snippets.js';

/** Candidates each way of searching contributes before the lists are merged. */
const CANDIDATES = 30;
/** A query's vector is kept this long, so asking again or changing a filter costs nothing. */
const QUERY_VECTOR_TTL_SECONDS = 600;

const vectorSchema = z.array(z.number());

export interface SearchOutcome {
  results: SearchResult[];
  semantic: SemanticStatus;
  embeddedChunks: number;
  totalChunks: number;
}

export interface RankRequest {
  query: string;
  filters: SearchBody['filters'];
  mode: SearchBody['mode'];
  /** How many of the best chunks to return. */
  limit: number;
  /** Recorded with the query's embedding call. */
  feature: 'search' | 'chat';
}

export interface RankOutcome {
  /** Best first. */
  ranked: FusedResult[];
  semantic: SemanticStatus;
  embeddedChunks: number;
}

export interface SearchService {
  /** Searches one repository. The caller has established that the user may read it. */
  search(repository: Repository, userId: string, body: SearchBody): Promise<SearchOutcome>;
  /**
   * The ranking `search` is built on: the IDs of the best chunks with their scores, and
   * nothing read from them. The repository must have been indexed.
   */
  rank(repository: Repository, userId: string, request: RankRequest): Promise<RankOutcome>;
}

export interface SearchServiceDependencies {
  db: Db;
  redis: Redis;
  logger: Logger;
  /** `null` when this server has no AI key: search then works by words and names only. */
  ai: Ai | null;
}

/** What a search by meaning alone answers when it cannot be carried out. */
function semanticUnavailable(status: SemanticStatus, retryAt: Date | null): AppError {
  switch (status) {
    case 'ack_required':
      return new AppError(
        'AI_ACK_REQUIRED',
        403,
        'This repository is private. Agree to AI processing for it before searching by meaning.',
      );
    case 'not_configured':
      return new AppError('AI_UNAVAILABLE', 503, 'AI features are not configured on this server.');
    case 'no_embeddings':
      return new AppError(
        'REPOSITORY_NOT_READY',
        409,
        'This repository has not been embedded yet. Index it again, or search by words.',
      );
    case 'quota_exhausted':
      return new AppError('AI_QUOTA_EXHAUSTED', 429, 'The AI quota is used up for now.', {
        details: { resetsAt: retryAt?.toISOString() ?? null },
      });
    default:
      return new AppError('AI_UNAVAILABLE', 502, 'The AI service could not be reached.');
  }
}

export function createSearchService(deps: SearchServiceDependencies): SearchService {
  const { db, redis, logger, ai } = deps;

  /** The query as a vector, from the cache when it was asked for a moment ago. */
  async function queryVector(
    client: Ai,
    query: string,
    userId: string,
    repositoryId: string,
    feature: RankRequest['feature'],
  ): Promise<number[]> {
    const { model, dimensions } = client.embedding;
    const digest = createHash('sha256')
      .update(`${model}\n${String(dimensions)}\n${query}`)
      .digest('hex');
    const key = `search:query-vector:${digest}`;

    try {
      const cached = await redis.get(key);
      if (cached !== null) {
        const parsed = vectorSchema.safeParse(JSON.parse(cached));
        if (parsed.success && parsed.data.length === dimensions) {
          return parsed.data;
        }
      }
    } catch {
      // The cache only saves a call; without it the query is embedded again.
    }

    const [vector] = await client.embed([codeQueryText(query)], {
      feature,
      priority: 'interactive',
      userId,
      repositoryId,
    });
    if (vector === undefined) {
      throw new Error('The query was not embedded');
    }
    await redis.set(key, JSON.stringify(vector), 'EX', QUERY_VECTOR_TTL_SECONDS).catch(() => null);
    return vector;
  }

  async function rank(
    repository: Repository,
    userId: string,
    body: RankRequest,
  ): Promise<RankOutcome> {
    if (repository.indexedCommitSha === null) {
      throw new AppError('REPOSITORY_NOT_READY', 409, 'This repository has not been indexed yet.');
    }
    const repositoryId = repository.id;
    const filter = scopeFilter(body.filters);

    // Whether the search by meaning can take part, and the query's vector if it can.
    let semantic: SemanticStatus = 'not_requested';
    let vector: number[] | null = null;
    let embeddedChunks = 0;
    let retryAt: Date | null = null;
    if (ai !== null && allowsAiProcessing(repository)) {
      embeddedChunks = await countEmbedded(db, repositoryId, ai.embedding.model);
    }
    if (body.mode !== 'lexical') {
      if (ai === null) {
        semantic = 'not_configured';
      } else if (!allowsAiProcessing(repository)) {
        semantic = 'ack_required';
      } else if (embeddedChunks === 0) {
        semantic = 'no_embeddings';
      } else {
        try {
          vector = await queryVector(ai, body.query, userId, repositoryId, body.feature);
          semantic = (await countPending(db, repositoryId)) > 0 ? 'partial' : 'used';
        } catch (error) {
          if (error instanceof AiQuotaError) {
            semantic = 'quota_exhausted';
            retryAt = error.retryAt;
          } else {
            semantic = 'unavailable';
            logger.warn(
              { repositoryId, reason: error instanceof Error ? error.name : 'unknown' },
              'the search query could not be embedded',
            );
          }
        }
      }
      if (body.mode === 'semantic' && vector === null) {
        throw semanticUnavailable(semantic, retryAt);
      }
    }

    const byWords = body.mode !== 'semantic';
    const [nearest, lexical, symbols] = await Promise.all([
      vector === null || ai === null
        ? []
        : nearestChunks(db, {
            repositoryId,
            model: ai.embedding.model,
            vector,
            filter,
            limit: CANDIDATES,
          }),
      byWords
        ? lexicalChunks(db, { repositoryId, query: body.query, filter, limit: CANDIDATES })
        : [],
      byWords
        ? symbolChunks(db, {
            repositoryId,
            names: extractIdentifiers(body.query),
            filter,
            limit: CANDIDATES,
          })
        : [],
    ]);

    const lists: RankedList[] = [
      { source: 'vector', ids: nearest.map((row) => row.id) },
      { source: 'lexical', ids: lexical.map((row) => row.id) },
      { source: 'symbol', ids: symbols.map((row) => row.id) },
    ];
    return { ranked: fuse(lists).slice(0, body.limit), semantic, embeddedChunks };
  }

  return {
    rank,

    async search(repository, userId, body) {
      const repositoryId = repository.id;
      const {
        ranked: top,
        semantic,
        embeddedChunks,
      } = await rank(repository, userId, {
        ...body,
        feature: 'search',
      });

      const chunks = new Map(
        (
          await db.codeChunk.findMany({
            // The repository again: an ID is only ever read as part of this repository.
            where: { repositoryId, id: { in: top.map((result) => result.id) } },
            select: {
              id: true,
              content: true,
              startLine: true,
              endLine: true,
              file: { select: { id: true, path: true, language: true } },
              symbol: { select: { id: true, qualifiedName: true, kind: true } },
            },
          })
        ).map((chunk) => [chunk.id, chunk]),
      );
      const terms = snippetTerms(body.query);
      const results: SearchResult[] = [];
      for (const { id, score, matchedBy } of top) {
        const chunk = chunks.get(id);
        if (chunk === undefined) {
          continue;
        }
        const { snippet, startLine } = buildSnippet(chunk.content, chunk.startLine, terms);
        results.push({
          chunkId: chunk.id,
          fileId: chunk.file.id,
          path: chunk.file.path,
          language: chunk.file.language,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          symbol: chunk.symbol,
          snippet,
          snippetStartLine: startLine,
          score,
          matchedBy,
        });
      }

      return { results, semantic, embeddedChunks, totalChunks: repository.chunkCount };
    },
  };
}
