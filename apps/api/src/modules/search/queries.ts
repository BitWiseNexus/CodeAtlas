import type { SearchFilters } from '@codeatlas/shared';
import { Prisma } from '../../generated/prisma/client.js';
import type { Db } from '../../lib/db.js';

/**
 * The full-text and symbol-name SQL of search. Everything from a request is a parameter;
 * search text is never spliced into a statement.
 *
 * Aliases shared with `embeddings/store.ts`, which runs the vector query with the same
 * filter: `c` for `code_chunks`, `f` for `files`, `s` for `symbols` (left joined).
 */

export interface RankedChunk {
  id: string;
  rank: number;
}

/** The conditions a request's filters put on a chunk. Always a valid condition. */
export function scopeFilter(filters: SearchFilters): Prisma.Sql {
  const conditions: Prisma.Sql[] = [Prisma.sql`TRUE`];
  if (filters.pathPrefix !== '') {
    // Compared literally: `%` and `_` in a path mean nothing here.
    conditions.push(
      Prisma.sql`(f.path = ${filters.pathPrefix} OR starts_with(f.path, ${`${filters.pathPrefix}/`}))`,
    );
  }
  if (filters.languages.length > 0) {
    const languages = filters.languages.map((language) => language.toLowerCase());
    conditions.push(Prisma.sql`lower(f.language) = ANY(${languages}::text[])`);
  }
  if (filters.kinds.length > 0) {
    conditions.push(Prisma.sql`s.kind::text = ANY(${[...filters.kinds]}::text[])`);
  }
  return Prisma.join(conditions, ' AND ');
}

/**
 * Chunks that contain words of the query, best first. The query goes through the same
 * splitting as the indexed text (`codeatlas_search_text`), so `refreshToken` finds
 * `refresh_token`, and its words are alternatives, not requirements: a chunk with more of
 * them, or with them in its path or symbol name, ranks higher. `websearch_to_tsquery`
 * accepts any text without ever raising a syntax error.
 */
export async function lexicalChunks(
  db: Db,
  input: { repositoryId: string; query: string; filter: Prisma.Sql; limit: number },
): Promise<RankedChunk[]> {
  return db.$queryRaw<RankedChunk[]>`
    WITH q AS (
      SELECT replace(
        websearch_to_tsquery('english', codeatlas_search_text(${input.query}))::text, '&', '|'
      )::tsquery AS tsq
    )
    SELECT c.id::text AS id, ts_rank(c.search_tsv, q.tsq, 1)::float8 AS rank
    FROM code_chunks AS c
    JOIN files AS f ON f.id = c.file_id
    LEFT JOIN symbols AS s ON s.id = c.symbol_id
    CROSS JOIN q
    WHERE c.repository_id = ${input.repositoryId}::uuid
      AND numnode(q.tsq) > 0
      AND c.search_tsv @@ q.tsq
      AND ${input.filter}
    ORDER BY rank DESC, c.id
    LIMIT ${input.limit}`;
}

/**
 * The chunks of symbols whose name is one of the given names or close to one: the whole
 * qualified name first, then the exact name, then names that are similar by trigrams
 * (which forgives a typo or a missing part). One chunk per symbol: its own first chunk,
 * or, for a symbol without one (a method of a class that fits one chunk), the chunk that
 * contains the line it starts at.
 */
export async function symbolChunks(
  db: Db,
  input: { repositoryId: string; names: readonly string[]; filter: Prisma.Sql; limit: number },
): Promise<RankedChunk[]> {
  if (input.names.length === 0) {
    return [];
  }
  return db.$queryRaw<RankedChunk[]>`
    WITH wanted AS (
      SELECT DISTINCT lower(name) AS name FROM unnest(${[...input.names]}::text[]) AS name
    ),
    matched AS (
      SELECT sym.id, sym.file_id, sym.start_line,
             max(CASE
               WHEN lower(sym.qualified_name) = w.name THEN 3
               WHEN lower(sym.name) = w.name THEN 2
               ELSE similarity(lower(sym.name), w.name)
             END)::float8 AS rank
      FROM wanted AS w
      JOIN symbols AS sym
        ON sym.repository_id = ${input.repositoryId}::uuid
       AND (lower(sym.qualified_name) = w.name OR lower(sym.name) = w.name OR sym.name % w.name)
      GROUP BY sym.id, sym.file_id, sym.start_line
    ),
    first_chunk AS (
      SELECT DISTINCT ON (m.id) c.id, m.rank
      FROM matched AS m
      JOIN code_chunks AS c
        ON c.file_id = m.file_id
       AND (c.symbol_id = m.id OR (c.start_line <= m.start_line AND c.end_line >= m.start_line))
      JOIN files AS f ON f.id = c.file_id
      LEFT JOIN symbols AS s ON s.id = c.symbol_id
      WHERE c.repository_id = ${input.repositoryId}::uuid AND ${input.filter}
      ORDER BY m.id, (c.symbol_id IS NOT DISTINCT FROM m.id) DESC, c.start_line
    )
    SELECT id::text AS id, max(rank)::float8 AS rank FROM first_chunk
    GROUP BY id
    ORDER BY rank DESC, id
    LIMIT ${input.limit}`;
}
