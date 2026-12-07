import type { SymbolKind } from '@codeatlas/shared';
import { Prisma } from '../../generated/prisma/client.js';
import type { Db, DbClient } from '../../lib/db.js';

/**
 * Everything that reads or writes `code_chunks.embedding`. The column has a type the ORM
 * does not know, so this is raw SQL, and all of it is here. Every value is a parameter.
 */

/** A vector as pgvector reads it. Only numbers go in, so nothing needs escaping. */
function vectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(',')}]`;
}

/** A chunk that has no vector yet, with what its embedding text is made of. */
export interface PendingChunk {
  id: string;
  contentHash: string;
  contextHeader: string;
  content: string;
  tokenEstimate: number;
  path: string;
  symbolName: string | null;
  symbolKind: SymbolKind | null;
}

/**
 * Carries vectors across the replacement of a file's chunks. A file that changed gets new
 * chunk rows, but most of its chunks have the same text as before: their vectors are set
 * aside before the old rows are deleted and given to the new rows with the same hash, so
 * only text that really changed is embedded again. Lives and dies with the transaction.
 */
export function createVectorCarry(tx: Prisma.TransactionClient, repositoryId: string) {
  let used = false;
  return {
    /** Sets aside the vectors of these files' chunks. Call before deleting the chunks. */
    async keep(fileIds: readonly string[]): Promise<void> {
      if (fileIds.length === 0) {
        return;
      }
      if (!used) {
        await tx.$executeRaw`
          CREATE TEMP TABLE IF NOT EXISTS codeatlas_kept_vectors (
            content_hash text PRIMARY KEY,
            embedding vector(768) NOT NULL,
            embedding_model text NOT NULL,
            embedded_at timestamptz(3)
          ) ON COMMIT DROP`;
        used = true;
      }
      await tx.$executeRaw`
        INSERT INTO codeatlas_kept_vectors (content_hash, embedding, embedding_model, embedded_at)
        SELECT DISTINCT ON (content_hash) content_hash, embedding, embedding_model, embedded_at
        FROM code_chunks
        WHERE repository_id = ${repositoryId}::uuid
          AND file_id = ANY(${[...fileIds]}::uuid[])
          AND embedding IS NOT NULL
          AND embedding_model IS NOT NULL
        ON CONFLICT (content_hash) DO NOTHING`;
    },

    /** Gives the vectors back to the chunks that now have that text. Returns how many. */
    async restore(): Promise<number> {
      if (!used) {
        return 0;
      }
      return tx.$executeRaw`
        UPDATE code_chunks AS c
        SET embedding = k.embedding, embedding_model = k.embedding_model, embedded_at = k.embedded_at
        FROM codeatlas_kept_vectors AS k
        WHERE c.repository_id = ${repositoryId}::uuid
          AND c.embedding IS NULL
          AND c.content_hash = k.content_hash`;
    },
  };
}

/**
 * Removes vectors made with another model than the one now configured, and forgets the
 * refusals of that model: vectors of two models cannot be compared, so the repository is
 * embedded again from the start.
 */
export async function discardOtherModels(
  db: DbClient,
  repositoryId: string,
  model: string,
): Promise<void> {
  const discarded = await db.$executeRaw`
    UPDATE code_chunks
    SET embedding = NULL, embedding_model = NULL, embedded_at = NULL
    WHERE repository_id = ${repositoryId}::uuid
      AND embedding IS NOT NULL
      AND embedding_model IS DISTINCT FROM ${model}`;
  if (discarded > 0) {
    await db.$executeRaw`
      UPDATE code_chunks SET embedding_error = NULL
      WHERE repository_id = ${repositoryId}::uuid AND embedding_error IS NOT NULL`;
  }
}

/** Chunks that still need a vector: none yet, and not refused for good. */
export async function countPending(db: DbClient, repositoryId: string): Promise<number> {
  const [row] = await db.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM code_chunks
    WHERE repository_id = ${repositoryId}::uuid
      AND embedding IS NULL AND embedding_error IS NULL`;
  return row?.count ?? 0;
}

/** Chunks that can be found by meaning with the given model. */
export async function countEmbedded(
  db: DbClient,
  repositoryId: string,
  model: string,
): Promise<number> {
  const [row] = await db.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM code_chunks
    WHERE repository_id = ${repositoryId}::uuid
      AND embedding IS NOT NULL AND embedding_model = ${model}`;
  return row?.count ?? 0;
}

/**
 * Gives chunks without a vector the vector of another chunk of the repository with the
 * same text and model, so the same text is never sent twice. Returns how many it served.
 */
export async function copyByHash(
  db: DbClient,
  repositoryId: string,
  model: string,
): Promise<number> {
  return db.$executeRaw`
    UPDATE code_chunks AS c
    SET embedding = source.embedding, embedding_model = source.embedding_model, embedded_at = now()
    FROM (
      SELECT DISTINCT ON (content_hash) content_hash, embedding, embedding_model
      FROM code_chunks
      WHERE repository_id = ${repositoryId}::uuid
        AND embedding IS NOT NULL AND embedding_model = ${model}
    ) AS source
    WHERE c.repository_id = ${repositoryId}::uuid
      AND c.embedding IS NULL AND c.embedding_error IS NULL
      AND c.content_hash = source.content_hash`;
}

/** The next chunks to embed, oldest first, with their file and symbol. */
export async function nextPending(
  db: DbClient,
  repositoryId: string,
  limit: number,
): Promise<PendingChunk[]> {
  return db.$queryRaw<PendingChunk[]>`
    SELECT c.id::text AS id, c.content_hash AS "contentHash", c.context_header AS "contextHeader",
           c.content, c.token_estimate AS "tokenEstimate", f.path,
           s.qualified_name AS "symbolName", s.kind::text AS "symbolKind"
    FROM code_chunks AS c
    JOIN files AS f ON f.id = c.file_id
    LEFT JOIN symbols AS s ON s.id = c.symbol_id
    WHERE c.repository_id = ${repositoryId}::uuid
      AND c.embedding IS NULL AND c.embedding_error IS NULL
    ORDER BY c.id
    LIMIT ${limit}`;
}

/**
 * Stores vectors, and gives the same vector to every other waiting chunk of the
 * repository with the same text. Chunks that were deleted or embedded in the meantime are
 * skipped. Returns how many rows received a vector.
 */
export async function saveVectors(
  db: Db,
  repositoryId: string,
  model: string,
  rows: readonly { contentHash: string; vector: readonly number[] }[],
): Promise<number> {
  if (rows.length === 0) {
    return 0;
  }
  const hashes = rows.map((row) => row.contentHash);
  const vectors = rows.map((row) => vectorLiteral(row.vector));
  return db.$executeRaw`
    UPDATE code_chunks AS c
    SET embedding = v.embedding::vector, embedding_model = ${model}, embedded_at = now()
    FROM unnest(${hashes}::text[], ${vectors}::text[]) AS v(content_hash, embedding)
    WHERE c.repository_id = ${repositoryId}::uuid
      AND c.embedding IS NULL
      AND c.content_hash = v.content_hash`;
}

/** Records that the AI service refused these chunks for good, so they are not sent again. */
export async function markRejected(
  db: Db,
  repositoryId: string,
  chunkIds: readonly string[],
  reason: string,
): Promise<void> {
  if (chunkIds.length === 0) {
    return;
  }
  await db.$executeRaw`
    UPDATE code_chunks SET embedding_error = ${reason}
    WHERE repository_id = ${repositoryId}::uuid
      AND id = ANY(${[...chunkIds]}::uuid[])
      AND embedding IS NULL`;
}

export interface NearestChunk {
  id: string;
  /** Cosine similarity, 1 for the same direction. */
  similarity: number;
}

/**
 * The chunks of a repository nearest to a vector, nearest first.
 *
 * `filter` narrows the search and is written by the `search` module against the aliases
 * used here: `c` for `code_chunks`, `f` for `files`, `s` for `symbols` (left joined).
 *
 * The index covers all repositories, so the scan is told to go on until enough rows of
 * this one have passed (`hnsw.iterative_scan`); the setting lasts for the transaction.
 */
export async function nearestChunks(
  db: Db,
  input: {
    repositoryId: string;
    model: string;
    vector: readonly number[];
    filter: Prisma.Sql;
    limit: number;
  },
): Promise<NearestChunk[]> {
  const vector = vectorLiteral(input.vector);
  const [, rows] = await db.$transaction([
    db.$executeRaw`SET LOCAL hnsw.iterative_scan = relaxed_order`,
    db.$queryRaw<NearestChunk[]>`
      SELECT c.id::text AS id, (1 - (c.embedding <=> ${vector}::vector))::float8 AS similarity
      FROM code_chunks AS c
      JOIN files AS f ON f.id = c.file_id
      LEFT JOIN symbols AS s ON s.id = c.symbol_id
      WHERE c.repository_id = ${input.repositoryId}::uuid
        AND c.embedding IS NOT NULL
        AND c.embedding_model = ${input.model}
        AND ${input.filter}
      ORDER BY c.embedding <=> ${vector}::vector
      LIMIT ${input.limit}`,
  ]);
  return rows;
}
