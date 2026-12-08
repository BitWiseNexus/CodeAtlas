import { createHash } from 'node:crypto';
import {
  ARCHITECTURE_NODE_LIMIT,
  architectureDataSchema,
  mermaidGroupKey,
  mermaidNodeKey,
  toMermaid,
  type ArchitectureData,
  type ExternalPackageSummary,
  type GraphEdge,
  type LabellingOutcome,
} from '@codeatlas/shared';
import type { GraphService } from '../graph/service.js';
import { ARCHITECTURE_PROMPT_VERSION, type DiagramLabels } from './prompts.js';

/**
 * A diagram is drawn at the shallowest grouping that shows at least this many
 * directories, so a repository whose code sits in one or two top-level directories
 * (`src/`, or `apps/` and `packages/`) is not drawn as two boxes.
 */
const MIN_NODES = 4;
/** Deepest grouping tried below the diagram's directory. */
const MAX_DEPTH = 4;
/** Outside packages listed with a diagram. */
export const EXTERNAL_PACKAGE_LIMIT = 15;

export interface ArchitectureNodeInput {
  /** Full path; empty for the repository root. */
  path: string;
  fileCount: number;
  /** Import statements to and from the other directories of the scope. */
  incoming: number;
  outgoing: number;
}

/** What a diagram is drawn from: computed from the stored import graph, never by a model. */
export interface ArchitectureInput {
  pathPrefix: string;
  depth: number;
  /** Sorted by path; a node's position is its key (`n0`, `n1`, ...). */
  nodes: ArchitectureNodeInput[];
  /** Between paths of `nodes`, sorted by source and target. */
  edges: GraphEdge[];
  externalPackages: ExternalPackageSummary[];
  truncated: boolean;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Groups the files under `pathPrefix` by directory, as deep as needed to show at least a
 * few directories and no deeper than keeps the diagram within `ARCHITECTURE_NODE_LIMIT`,
 * and keeps the directories with the most imports to and from the others.
 */
export async function aggregateArchitecture(
  graph: Pick<GraphService, 'getGraph' | 'getExternalPackages'>,
  repositoryId: string,
  pathPrefix: string,
): Promise<ArchitectureInput> {
  let chosen = await graph.getGraph(repositoryId, { level: 'directory', pathPrefix, depth: 1 });
  let depth = 1;
  for (let next = 2; next <= MAX_DEPTH && chosen.nodes.length < MIN_NODES; next += 1) {
    const deeper = await graph.getGraph(repositoryId, {
      level: 'directory',
      pathPrefix,
      depth: next,
    });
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
  const edges = chosen.edges
    .filter((edge) => paths.has(edge.source) && paths.has(edge.target))
    .sort((a, b) => compare(a.source, b.source) || compare(a.target, b.target));

  return {
    pathPrefix,
    depth,
    nodes: kept
      .map((node) => ({
        path: node.path,
        fileCount: node.fileCount,
        incoming: node.incoming,
        outgoing: node.outgoing,
      }))
      .sort((a, b) => compare(a.path, b.path)),
    edges,
    externalPackages: await graph.getExternalPackages(
      repositoryId,
      pathPrefix,
      EXTERNAL_PACKAGE_LIMIT,
    ),
    truncated: chosen.truncated || chosen.nodes.length > kept.length,
  };
}

/**
 * The hash of what the labels depend on: the prompt version, the directories, which of
 * them import which, and the packages. Not the counts: a diagram whose structure is
 * unchanged keeps its labels, and is only drawn again with the new numbers.
 */
export function labelInputHash(input: ArchitectureInput): string {
  const structure = {
    version: ARCHITECTURE_PROMPT_VERSION,
    pathPrefix: input.pathPrefix,
    depth: input.depth,
    nodes: input.nodes.map((node) => node.path),
    edges: input.edges.map((edge) => [edge.source, edge.target]),
    packages: input.externalPackages.map((entry) => entry.name),
  };
  return createHash('sha256').update(JSON.stringify(structure)).digest('hex');
}

/**
 * Where a node is: its path below the diagram's directory, or, for the files directly in
 * that directory, which directory they are in.
 */
function placeOf(path: string, pathPrefix: string): string {
  if (path === pathPrefix) {
    return pathPrefix === '' ? 'files in the root' : `files in ${pathPrefix}`;
  }
  return pathPrefix === '' ? path : path.slice(pathPrefix.length + 1);
}

/** How a directory is named when nothing better is known: where it is. */
export function defaultLabel(path: string, pathPrefix: string): string {
  const place = placeOf(path, pathPrefix);
  return path === pathPrefix ? `(${place})` : place;
}

/** Labels that were given to the same diagram before, read back from a stored artifact. */
export function storedLabels(data: unknown, input: ArchitectureInput): DiagramLabels | null {
  const parsed = architectureDataSchema.safeParse(data);
  if (!parsed.success) {
    return null;
  }
  const stored = parsed.data;
  if (stored.labelling !== 'labelled' || stored.narrative === null) {
    return null;
  }
  const position = new Map(input.nodes.map((node, index) => [node.path, index]));
  const nodes: DiagramLabels['nodes'] = new Map();
  for (const node of stored.nodes) {
    const index = position.get(node.path);
    if (index !== undefined && node.name !== null) {
      nodes.set(index, { label: node.name, description: node.description });
    }
  }
  return {
    narrative: stored.narrative,
    groups: stored.groups.map((group) => ({
      name: group.name,
      description: group.description,
      nodes: group.nodes.flatMap((path) => {
        const index = position.get(path);
        return index === undefined ? [] : [index];
      }),
    })),
    nodes,
  };
}

/**
 * The diagram: its data, with the model's names where it gave them, and its Mermaid text.
 * Every node and edge comes from `input`; labels only name them.
 */
export function drawArchitecture(
  input: ArchitectureInput,
  labels: DiagramLabels | null,
  labelling: LabellingOutcome,
): { data: ArchitectureData; mermaid: string } {
  const nodes = input.nodes.map((node, index) => {
    const given = labels?.nodes.get(index);
    return {
      key: mermaidNodeKey(index),
      path: node.path,
      label:
        given === undefined
          ? defaultLabel(node.path, input.pathPrefix)
          : `${given.label} (${placeOf(node.path, input.pathPrefix)})`,
      name: given?.label ?? null,
      description: given?.description ?? null,
      fileCount: node.fileCount,
      incoming: node.incoming,
      outgoing: node.outgoing,
    };
  });
  const groups = (labels?.groups ?? [])
    .map((group) => ({
      name: group.name,
      description: group.description,
      nodes: group.nodes.flatMap((index) => {
        const node = input.nodes[index];
        return node === undefined ? [] : [node.path];
      }),
    }))
    .filter((group) => group.nodes.length > 0)
    .map((group, index) => ({ key: mermaidGroupKey(index), ...group }));

  const mermaid = toMermaid({
    nodes: nodes.map((node) => ({ id: node.path, label: node.label })),
    edges: input.edges,
    groups: groups.map((group) => ({ label: group.name, nodes: group.nodes })),
  });

  return {
    data: {
      pathPrefix: input.pathPrefix,
      depth: input.depth,
      nodes,
      edges: input.edges,
      groups,
      externalPackages: input.externalPackages,
      truncated: input.truncated,
      labelling,
      narrative: labels?.narrative ?? null,
    },
    mermaid,
  };
}
