import {
  DEPENDENTS_LIMIT,
  GRAPH_EDGE_LIMIT,
  GRAPH_NODE_LIMIT,
  type DependencyGraph,
  type DependencyKind,
  type ExternalPackageSummary,
  type FileDependencies,
  type FileDependent,
  type FileDependents,
  type FileRef,
  type GraphNode,
  type GraphQuery,
} from '@codeatlas/shared';
import type { Db } from '../../lib/db.js';
import {
  findDependents,
  findExternalPackages,
  findGraphEdges,
  findGraphNodes,
  findNearerImports,
  findReach,
  findSymbolUses,
  type SymbolUseRow,
} from './queries.js';

/**
 * Read access to the dependency graph that indexing stored. Every lookup includes the
 * repository's ID, so a file of another repository finds nothing.
 *
 * This file must not import the parser or the resolvers: the API process only reads.
 */
export interface GraphService {
  /** What a file imports, or `null` if the repository has no such file. */
  getDependencies(repositoryId: string, fileId: string): Promise<FileDependencies | null>;
  /** The files that import a file, up to `depth` imports away; `null` if there is no such file. */
  getDependents(
    repositoryId: string,
    fileId: string,
    depth: number,
  ): Promise<FileDependents | null>;
  /** The imports between the files or the directories of a repository. */
  getGraph(repositoryId: string, query: GraphQuery): Promise<DependencyGraph>;
  /** The outside packages that files under a directory import most, at most `limit`. */
  getExternalPackages(
    repositoryId: string,
    pathPrefix: string,
    limit: number,
  ): Promise<ExternalPackageSummary[]>;
  /**
   * Every file that imports one of the given files, directly or through other files, up
   * to `depth` imports away, with its distance to the nearest of them; the nearest first,
   * then by path. The given files are not among them.
   */
  getReach(
    repositoryId: string,
    fileIds: readonly string[],
    depth: number,
  ): Promise<FileDependent[]>;
  /**
   * The imports that lead from one of the given files to another that is exactly one step
   * nearer, where `distance` says how near each file is. One entry for each pair of files.
   */
  getNearerImports(
    repositoryId: string,
    files: readonly { id: string; distance: number }[],
  ): Promise<ImportBetween[]>;
  /** For each pair of files, the symbols of the second that the first is known to use. */
  getSymbolUses(
    repositoryId: string,
    pairs: readonly { sourceFileId: string; targetFileId: string }[],
  ): Promise<SymbolUseRow[]>;
}

interface ImportGroup {
  specifiers: string[];
  kinds: DependencyKind[];
  importedNames: string[];
  line: number;
}

/** What the import statements of one file that lead to another have in common. */
export interface ImportBetween extends ImportGroup {
  sourceId: string;
  targetId: string;
}

function addOnce<T>(list: T[], value: T): void {
  if (!list.includes(value)) {
    list.push(value);
  }
}

/** Adds one import statement to the group of statements that lead to the same place. */
function collect<K>(
  groups: Map<K, ImportGroup>,
  key: K,
  row: { specifier: string; kind: DependencyKind; importedNames: string[]; line: number },
): void {
  let group = groups.get(key);
  if (group === undefined) {
    group = { specifiers: [], kinds: [], importedNames: [], line: row.line };
    groups.set(key, group);
  }
  addOnce(group.specifiers, row.specifier);
  addOnce(group.kinds, row.kind);
  for (const name of row.importedNames) {
    addOnce(group.importedNames, name);
  }
  group.line = Math.min(group.line, row.line);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function createGraphService(deps: { db: Db }): GraphService {
  const { db } = deps;

  const fileExists = async (repositoryId: string, fileId: string): Promise<boolean> =>
    (await db.file.findFirst({ where: { id: fileId, repositoryId }, select: { id: true } })) !==
    null;

  return {
    async getDependencies(repositoryId, fileId) {
      if (!(await fileExists(repositoryId, fileId))) {
        return null;
      }
      const rows = await db.fileDependency.findMany({
        where: { repositoryId, sourceFileId: fileId },
        orderBy: [{ line: 'asc' }, { id: 'asc' }],
        select: {
          specifier: true,
          kind: true,
          importedNames: true,
          line: true,
          isExternal: true,
          externalPackage: true,
          target: { select: { id: true, path: true, language: true } },
        },
      });

      const targets = new Map<string, FileRef>();
      const files = new Map<string, ImportGroup>();
      const packages = new Map<string, ImportGroup>();
      const unresolved = new Map<string, ImportGroup>();
      for (const row of rows) {
        if (row.target !== null) {
          targets.set(row.target.id, row.target);
          collect(files, row.target.id, row);
        } else if (row.isExternal) {
          // An address or the like has no package name; it is listed as it was written.
          collect(packages, row.externalPackage ?? row.specifier, row);
        } else {
          collect(unresolved, row.specifier, row);
        }
      }

      return {
        fileId,
        files: [...files]
          .flatMap(([id, group]) => {
            const file = targets.get(id);
            return file === undefined ? [] : [{ file, ...group }];
          })
          .sort((a, b) => compare(a.file.path, b.file.path)),
        packages: [...packages]
          .map(([name, group]) => ({ name, ...group }))
          .sort((a, b) => compare(a.name, b.name)),
        unresolved: [...unresolved].map(([specifier, group]) => ({
          specifier,
          kinds: group.kinds,
          importedNames: group.importedNames,
          line: group.line,
        })),
      };
    },

    async getDependents(repositoryId, fileId, depth) {
      if (!(await fileExists(repositoryId, fileId))) {
        return null;
      }
      const rows = await findDependents(db, repositoryId, fileId, depth, DEPENDENTS_LIMIT + 1);
      return {
        fileId,
        depth,
        files: rows.slice(0, DEPENDENTS_LIMIT).map(({ distance, ...file }) => ({ file, distance })),
        truncated: rows.length > DEPENDENTS_LIMIT,
      };
    },

    async getGraph(repositoryId, { level, pathPrefix, depth }) {
      const scope = { level, pathPrefix, depth };
      const found = await findGraphNodes(db, repositoryId, scope, GRAPH_NODE_LIMIT + 1);
      const kept = found.slice(0, GRAPH_NODE_LIMIT);
      const edges =
        kept.length < 2
          ? []
          : await findGraphEdges(
              db,
              repositoryId,
              scope,
              kept.map((row) => row.node),
              GRAPH_EDGE_LIMIT + 1,
            );

      let nodes: GraphNode[];
      if (level === 'file') {
        const files = new Map(
          (
            await db.file.findMany({
              where: { repositoryId, path: { in: kept.map((row) => row.node) } },
              select: { id: true, path: true, language: true },
            })
          ).map((file) => [file.path, file]),
        );
        nodes = kept.map((row) => ({
          id: row.node,
          type: 'file',
          path: row.node,
          fileId: files.get(row.node)?.id ?? null,
          language: files.get(row.node)?.language ?? null,
          fileCount: row.fileCount,
          outgoing: row.outgoing,
          incoming: row.incoming,
        }));
      } else {
        // The query names a directory relative to the prefix; the answer by its full path.
        const full = (relative: string) =>
          relative === '' ? pathPrefix : pathPrefix === '' ? relative : `${pathPrefix}/${relative}`;
        nodes = kept.map((row) => ({
          id: full(row.node),
          type: 'directory',
          path: full(row.node),
          fileId: null,
          language: null,
          fileCount: row.fileCount,
          outgoing: row.outgoing,
          incoming: row.incoming,
        }));
        for (const edge of edges) {
          edge.source = full(edge.source);
          edge.target = full(edge.target);
        }
      }

      return {
        level,
        pathPrefix,
        nodes,
        edges: edges.slice(0, GRAPH_EDGE_LIMIT),
        truncated: found.length > GRAPH_NODE_LIMIT || edges.length > GRAPH_EDGE_LIMIT,
      };
    },

    getExternalPackages: (repositoryId, pathPrefix, limit) =>
      findExternalPackages(db, repositoryId, pathPrefix, limit),

    async getReach(repositoryId, fileIds, depth) {
      if (fileIds.length === 0) {
        return [];
      }
      const rows = await findReach(db, repositoryId, fileIds, depth);
      return rows.map(({ distance, ...file }) => ({ file, distance }));
    },

    async getNearerImports(repositoryId, files) {
      if (files.length === 0) {
        return [];
      }
      const groups = new Map<string, ImportGroup>();
      const ends = new Map<string, { sourceId: string; targetId: string }>();
      for (const row of await findNearerImports(db, repositoryId, files)) {
        const key = `${row.sourceId} ${row.targetId}`;
        collect(groups, key, row);
        ends.set(key, { sourceId: row.sourceId, targetId: row.targetId });
      }
      return [...groups].flatMap(([key, group]) => {
        const pair = ends.get(key);
        return pair === undefined ? [] : [{ ...pair, ...group }];
      });
    },

    getSymbolUses: (repositoryId, pairs) =>
      pairs.length === 0 ? Promise.resolve([]) : findSymbolUses(db, repositoryId, pairs),
  };
}
