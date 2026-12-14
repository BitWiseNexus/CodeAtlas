import type { DependencyKind, GraphLevel, ReferenceKind } from '@codeatlas/shared';
import { Prisma } from '../../generated/prisma/client.js';
import type { Db } from '../../lib/db.js';

/**
 * The graph queries that the ORM cannot express: walking import edges, grouping them by
 * directory, and matching uses of symbols to pairs of files. All SQL over
 * `file_dependencies` that is not a plain lookup lives here, and every value reaches the
 * database as a parameter.
 */

export interface DependentRow {
  id: string;
  path: string;
  language: string | null;
  distance: number;
}

/**
 * The files that import a file, directly or through other files, with the length of the
 * shortest way to it. The nearest come first; at most `limit` rows.
 *
 * Ends on a cycle of imports: the walk stops `depth` steps from the file, and a file
 * reached twice at the same distance is followed once.
 */
export function findDependents(
  db: Db,
  repositoryId: string,
  fileId: string,
  depth: number,
  limit: number,
): Promise<DependentRow[]> {
  return db.$queryRaw<DependentRow[]>`
    WITH RECURSIVE dependents (file_id, distance) AS (
      SELECT d.source_file_id, 1
      FROM file_dependencies d
      WHERE d.repository_id = ${repositoryId}::uuid
        AND d.target_file_id = ${fileId}::uuid
      UNION
      SELECT d.source_file_id, dependents.distance + 1
      FROM file_dependencies d
      JOIN dependents ON d.target_file_id = dependents.file_id
      WHERE d.repository_id = ${repositoryId}::uuid
        AND dependents.distance < ${depth}::int
    )
    SELECT f.id, f.path, f.language, MIN(dependents.distance)::int AS distance
    FROM dependents
    JOIN files f ON f.id = dependents.file_id
    WHERE f.repository_id = ${repositoryId}::uuid
      AND f.id <> ${fileId}::uuid
    GROUP BY f.id, f.path, f.language
    ORDER BY distance, f.path COLLATE "C"
    LIMIT ${limit}::int
  `;
}

export interface GraphScope {
  level: GraphLevel;
  /** A directory, without slashes around it; empty for the whole repository. */
  pathPrefix: string;
  /** At the directory level: how many levels below the prefix files are grouped by. */
  depth: number;
}

export interface GraphNodeRow {
  /** A file's path, or a directory's path relative to the prefix (empty: the prefix itself). */
  node: string;
  fileCount: number;
  outgoing: number;
  incoming: number;
}

export interface GraphEdgeRow {
  source: string;
  target: string;
  weight: number;
}

/**
 * The files a graph is about, each with the node it belongs to: itself, or the directory
 * it is grouped under. Left-out files take part only if something imports them.
 */
function scopeOf(repositoryId: string, scope: GraphScope): Prisma.Sql {
  const prefix = scope.pathPrefix === '' ? '' : `${scope.pathPrefix}/`;
  const node =
    scope.level === 'file'
      ? Prisma.sql`f.path`
      : // The first `depth` directories below the prefix; a file directly in it has none.
        Prisma.sql`array_to_string(
          (string_to_array(substr(f.path, char_length(${prefix}::text) + 1), '/'))[
            1:LEAST(
              ${scope.depth}::int,
              cardinality(string_to_array(substr(f.path, char_length(${prefix}::text) + 1), '/')) - 1
            )
          ],
          '/'
        )`;
  return Prisma.sql`
    SELECT f.id, ${node} AS node
    FROM files f
    WHERE f.repository_id = ${repositoryId}::uuid
      AND starts_with(f.path, ${prefix}::text)
      AND (
        f.parse_status <> 'skipped'
        OR EXISTS (SELECT 1 FROM file_dependencies i WHERE i.target_file_id = f.id)
      )
  `;
}

/** Import statements between two different nodes, counted. */
function edgesOf(repositoryId: string): Prisma.Sql {
  return Prisma.sql`
    SELECT s.node AS source, t.node AS target, COUNT(*)::int AS weight
    FROM file_dependencies d
    JOIN scope s ON s.id = d.source_file_id
    JOIN scope t ON t.id = d.target_file_id
    WHERE d.repository_id = ${repositoryId}::uuid
      AND s.node <> t.node
    GROUP BY s.node, t.node
  `;
}

/**
 * The nodes of a graph with how many imports lead from and to each, those with the most
 * first; at most `limit` rows.
 */
export function findGraphNodes(
  db: Db,
  repositoryId: string,
  scope: GraphScope,
  limit: number,
): Promise<GraphNodeRow[]> {
  return db.$queryRaw<GraphNodeRow[]>`
    WITH scope AS (${scopeOf(repositoryId, scope)}),
    edges AS (${edgesOf(repositoryId)}),
    degree AS (
      SELECT ends.node,
             SUM(ends.outgoing)::int AS outgoing,
             SUM(ends.incoming)::int AS incoming
      FROM (
        SELECT source AS node, weight AS outgoing, 0 AS incoming FROM edges
        UNION ALL
        SELECT target AS node, 0 AS outgoing, weight AS incoming FROM edges
      ) ends
      GROUP BY ends.node
    )
    SELECT n.node,
           n.file_count AS "fileCount",
           COALESCE(g.outgoing, 0)::int AS outgoing,
           COALESCE(g.incoming, 0)::int AS incoming
    FROM (SELECT node, COUNT(*)::int AS file_count FROM scope GROUP BY node) n
    LEFT JOIN degree g ON g.node = n.node
    ORDER BY COALESCE(g.outgoing, 0) + COALESCE(g.incoming, 0) DESC, n.node COLLATE "C"
    LIMIT ${limit}::int
  `;
}

/** The edges between the given nodes of a graph, the heaviest first; at most `limit` rows. */
export function findGraphEdges(
  db: Db,
  repositoryId: string,
  scope: GraphScope,
  nodes: readonly string[],
  limit: number,
): Promise<GraphEdgeRow[]> {
  return db.$queryRaw<GraphEdgeRow[]>`
    WITH scope AS (${scopeOf(repositoryId, scope)}),
    edges AS (${edgesOf(repositoryId)})
    SELECT source, target, weight
    FROM edges
    WHERE source = ANY(${[...nodes]}::text[])
      AND target = ANY(${[...nodes]}::text[])
    ORDER BY weight DESC, source COLLATE "C", target COLLATE "C"
    LIMIT ${limit}::int
  `;
}

/**
 * The groups of nodes in which every node can be reached from every other (Tarjan's
 * algorithm, without recursion so that a long chain cannot exhaust the stack). Groups of
 * one are left out. Each group is sorted, and the groups by their first member.
 */
export function stronglyConnected(edges: readonly (readonly [string, string])[]): string[][] {
  const successors = new Map<string, string[]>();
  for (const [from, to] of edges) {
    const list = successors.get(from);
    if (list === undefined) {
      successors.set(from, [to]);
    } else {
      list.push(to);
    }
    if (!successors.has(to)) {
      successors.set(to, []);
    }
  }

  const order = new Map<string, number>();
  const lowest = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const groups: string[][] = [];
  let counter = 0;

  const visit = (node: string) => {
    order.set(node, counter);
    lowest.set(node, counter);
    counter += 1;
    stack.push(node);
    onStack.add(node);
  };
  const lower = (node: string, value: number | undefined) => {
    const current = lowest.get(node);
    if (value !== undefined && current !== undefined && value < current) {
      lowest.set(node, value);
    }
  };

  for (const root of successors.keys()) {
    if (order.has(root)) {
      continue;
    }
    visit(root);
    const work: { node: string; next: number }[] = [{ node: root, next: 0 }];
    for (let frame = work.at(-1); frame !== undefined; frame = work.at(-1)) {
      const target = successors.get(frame.node)?.[frame.next];
      if (target !== undefined) {
        frame.next += 1;
        if (!order.has(target)) {
          visit(target);
          work.push({ node: target, next: 0 });
        } else if (onStack.has(target)) {
          lower(frame.node, order.get(target));
        }
        continue;
      }
      // Every edge of the node has been followed.
      work.pop();
      const parent = work.at(-1);
      if (parent !== undefined) {
        lower(parent.node, lowest.get(frame.node));
      }
      if (lowest.get(frame.node) === order.get(frame.node)) {
        const group: string[] = [];
        for (let member = stack.pop(); member !== undefined; member = stack.pop()) {
          onStack.delete(member);
          group.push(member);
          if (member === frame.node) {
            break;
          }
        }
        if (group.length > 1) {
          groups.push(group.sort());
        }
      }
    }
  }
  return groups.sort((a, b) => ((a[0] ?? '') < (b[0] ?? '') ? -1 : 1));
}

/**
 * The import cycles of a repository: groups of files that all import each other, directly
 * or through other files of the group, as paths. A file that imports itself is not one.
 */
export async function findCycles(db: Db, repositoryId: string): Promise<string[][]> {
  const rows = await db.$queryRaw<{ source: string; target: string }[]>`
    SELECT DISTINCT s.path AS source, t.path AS target
    FROM file_dependencies d
    JOIN files s ON s.id = d.source_file_id
    JOIN files t ON t.id = d.target_file_id
    WHERE d.repository_id = ${repositoryId}::uuid
      AND d.source_file_id <> d.target_file_id
  `;
  return stronglyConnected(rows.map((row) => [row.source, row.target] as const));
}

export interface ExternalPackageRow {
  name: string;
  imports: number;
  files: number;
}

/**
 * The packages from outside the repository that files under a directory import, those
 * used by the most files first; at most `limit` rows. An import without a package name
 * (an address, say) is not counted.
 */
export function findExternalPackages(
  db: Db,
  repositoryId: string,
  pathPrefix: string,
  limit: number,
): Promise<ExternalPackageRow[]> {
  const prefix = pathPrefix === '' ? '' : `${pathPrefix}/`;
  return db.$queryRaw<ExternalPackageRow[]>`
    SELECT d.external_package AS name,
           COUNT(*)::int AS imports,
           COUNT(DISTINCT d.source_file_id)::int AS files
    FROM file_dependencies d
    JOIN files f ON f.id = d.source_file_id
    WHERE d.repository_id = ${repositoryId}::uuid
      AND d.is_external
      AND d.external_package IS NOT NULL
      AND starts_with(f.path, ${prefix}::text)
    GROUP BY d.external_package
    ORDER BY files DESC, imports DESC, d.external_package COLLATE "C"
    LIMIT ${limit}::int
  `;
}

/**
 * Every file from which one of the given files can be reached by following imports, at
 * most `depth` of them, with the length of the shortest way to the nearest of the given
 * files. The given files themselves are left out. The nearest come first.
 *
 * Ends on a cycle of imports for the same reason `findDependents` does.
 */
export function findReach(
  db: Db,
  repositoryId: string,
  fileIds: readonly string[],
  depth: number,
): Promise<DependentRow[]> {
  return db.$queryRaw<DependentRow[]>`
    WITH RECURSIVE reach (file_id, distance) AS (
      SELECT start.id, 0
      FROM unnest(${[...fileIds]}::uuid[]) AS start (id)
      UNION
      SELECT d.source_file_id, reach.distance + 1
      FROM file_dependencies d
      JOIN reach ON d.target_file_id = reach.file_id
      WHERE d.repository_id = ${repositoryId}::uuid
        AND reach.distance < ${depth}::int
    )
    SELECT f.id, f.path, f.language, MIN(reach.distance)::int AS distance
    FROM reach
    JOIN files f ON f.id = reach.file_id
    WHERE f.repository_id = ${repositoryId}::uuid
    GROUP BY f.id, f.path, f.language
    HAVING MIN(reach.distance) > 0
    ORDER BY distance, f.path COLLATE "C"
  `;
}

export interface NearerImportRow {
  sourceId: string;
  targetId: string;
  specifier: string;
  kind: DependencyKind;
  importedNames: string[];
  line: number;
}

/**
 * The import statements that lead from one of the given files to another that is exactly
 * one step nearer, where `distance` says how near each file is. By line within a file.
 */
export function findNearerImports(
  db: Db,
  repositoryId: string,
  files: readonly { id: string; distance: number }[],
): Promise<NearerImportRow[]> {
  return db.$queryRaw<NearerImportRow[]>`
    WITH reach AS (
      SELECT *
      FROM unnest(
        ${files.map((file) => file.id)}::uuid[],
        ${files.map((file) => file.distance)}::int[]
      ) AS given (file_id, distance)
    )
    SELECT d.source_file_id AS "sourceId",
           d.target_file_id AS "targetId",
           d.specifier,
           d.kind::text AS kind,
           d.imported_names AS "importedNames",
           d.line
    FROM file_dependencies d
    JOIN reach s ON s.file_id = d.source_file_id
    JOIN reach t ON t.file_id = d.target_file_id
    WHERE d.repository_id = ${repositoryId}::uuid
      AND t.distance = s.distance - 1
    ORDER BY d.source_file_id, d.line, d.id
  `;
}

export interface SymbolUseRow {
  sourceFileId: string;
  targetFileId: string;
  /** The used symbol's name with its enclosing symbols. */
  name: string;
  kind: ReferenceKind;
}

/**
 * For each pair of files, the symbols of the second that the first uses, once per symbol
 * and kind of use. Only uses that were followed through an import to the symbol count:
 * a name matched by guessing is not evidence that this file is used.
 */
export function findSymbolUses(
  db: Db,
  repositoryId: string,
  pairs: readonly { sourceFileId: string; targetFileId: string }[],
): Promise<SymbolUseRow[]> {
  return db.$queryRaw<SymbolUseRow[]>`
    SELECT pair.source_id AS "sourceFileId",
           pair.target_id AS "targetFileId",
           s.qualified_name AS name,
           r.kind::text AS kind
    FROM unnest(
      ${pairs.map((pair) => pair.sourceFileId)}::uuid[],
      ${pairs.map((pair) => pair.targetFileId)}::uuid[]
    ) AS pair (source_id, target_id)
    JOIN symbol_references r ON r.source_file_id = pair.source_id
    JOIN symbols s ON s.id = r.target_symbol_id AND s.file_id = pair.target_id
    WHERE r.repository_id = ${repositoryId}::uuid
      AND r.resolution = 'import_resolved'
    GROUP BY pair.source_id, pair.target_id, s.qualified_name, r.kind
    ORDER BY pair.source_id, s.qualified_name COLLATE "C", r.kind
  `;
}
