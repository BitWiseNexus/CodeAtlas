/**
 * The shape of an architecture diagram: which directories and imports are drawn, and how
 * a directory is named when no model has named it. Used by the API for stored diagrams
 * and by the web app for diagrams drawn on the fly, so both show the same thing.
 */
import { ARCHITECTURE_NODE_LIMIT } from './analysis.js';
import type { DependencyGraph, GraphEdge } from './graph.js';

/**
 * A diagram is drawn at the shallowest grouping that shows at least this many
 * directories, so a repository whose code sits in one or two top-level directories
 * (`src/`, or `apps/` and `packages/`) is not drawn as two boxes.
 */
export const ARCHITECTURE_MIN_NODES = 4;
/** Deepest grouping tried below the diagram's directory. */
export const ARCHITECTURE_MAX_DEPTH = 4;

export interface ArchitectureShapeNode {
  /** Full path; empty for the repository root. */
  path: string;
  fileCount: number;
  /** Import statements to and from the other directories of the diagram's directory. */
  incoming: number;
  outgoing: number;
}

export interface ArchitectureShape {
  /** How many directory levels below the diagram's directory the files are grouped by. */
  depth: number;
  /** Sorted by path; a node's position is its key in the Mermaid text (`n0`, `n1`, ...). */
  nodes: ArchitectureShapeNode[];
  /** Between paths of `nodes`, sorted by source and target. */
  edges: GraphEdge[];
  /** Directories or imports were left out to keep the diagram readable. */
  truncated: boolean;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Chooses what a diagram shows. `load` returns the directory-level dependency graph of
 * the diagram's directory grouped `depth` levels deep. The grouping is as deep as needed
 * to show at least a few directories and no deeper than keeps the diagram within
 * `ARCHITECTURE_NODE_LIMIT`; of more directories, those with the most imports to and from
 * the others are kept.
 */
export async function selectArchitectureShape(
  load: (depth: number) => Promise<DependencyGraph>,
): Promise<ArchitectureShape> {
  let chosen = await load(1);
  let depth = 1;
  for (
    let next = 2;
    next <= ARCHITECTURE_MAX_DEPTH && chosen.nodes.length < ARCHITECTURE_MIN_NODES;
    next += 1
  ) {
    const deeper = await load(next);
    if (deeper.nodes.length > ARCHITECTURE_NODE_LIMIT) {
      // Too many to read: the shallower grouping is drawn.
      break;
    }
    // A level that only renames the same directories (`src/` below each) is skipped.
    if (deeper.nodes.length > chosen.nodes.length) {
      chosen = deeper;
      depth = next;
    }
  }

  // The graph lists the most connected directories first.
  const kept = chosen.nodes.slice(0, ARCHITECTURE_NODE_LIMIT);
  const paths = new Set(kept.map((node) => node.path));

  return {
    depth,
    nodes: kept
      .map((node) => ({
        path: node.path,
        fileCount: node.fileCount,
        incoming: node.incoming,
        outgoing: node.outgoing,
      }))
      .sort((a, b) => compare(a.path, b.path)),
    edges: chosen.edges
      .filter((edge) => paths.has(edge.source) && paths.has(edge.target))
      .sort((a, b) => compare(a.source, b.source) || compare(a.target, b.target)),
    truncated: chosen.truncated || chosen.nodes.length > kept.length,
  };
}

/**
 * Where a node is: its path below the diagram's directory, or, for the files directly in
 * that directory, which directory they are in.
 */
export function architecturePlace(path: string, pathPrefix: string): string {
  if (path === pathPrefix) {
    return pathPrefix === '' ? 'files in the root' : `files in ${pathPrefix}`;
  }
  return pathPrefix === '' ? path : path.slice(pathPrefix.length + 1);
}

/** How a directory is named when nothing better is known: where it is. */
export function defaultArchitectureLabel(path: string, pathPrefix: string): string {
  const place = architecturePlace(path, pathPrefix);
  return path === pathPrefix ? `(${place})` : place;
}
