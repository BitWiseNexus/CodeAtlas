import { createHash } from 'node:crypto';
import {
  architectureDataSchema,
  architecturePlace,
  defaultArchitectureLabel,
  mermaidGroupKey,
  mermaidNodeKey,
  selectArchitectureShape,
  toMermaid,
  type ArchitectureData,
  type ArchitectureShape,
  type ExternalPackageSummary,
  type LabellingOutcome,
} from '@codeatlas/shared';
import type { GraphService } from '../graph/service.js';
import { ARCHITECTURE_PROMPT_VERSION, type DiagramLabels } from './prompts.js';

/** Outside packages listed with a diagram. */
export const EXTERNAL_PACKAGE_LIMIT = 15;

/** What a diagram is drawn from: computed from the stored import graph, never by a model. */
export interface ArchitectureInput extends ArchitectureShape {
  pathPrefix: string;
  externalPackages: ExternalPackageSummary[];
}

/**
 * The directories and imports of `pathPrefix` as a diagram shows them (the shape is
 * chosen by `selectArchitectureShape`, which the web app uses as well), with the outside
 * packages used most.
 */
export async function aggregateArchitecture(
  graph: Pick<GraphService, 'getGraph' | 'getExternalPackages'>,
  repositoryId: string,
  pathPrefix: string,
): Promise<ArchitectureInput> {
  const shape = await selectArchitectureShape((depth) =>
    graph.getGraph(repositoryId, { level: 'directory', pathPrefix, depth }),
  );
  return {
    pathPrefix,
    ...shape,
    externalPackages: await graph.getExternalPackages(
      repositoryId,
      pathPrefix,
      EXTERNAL_PACKAGE_LIMIT,
    ),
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
          ? defaultArchitectureLabel(node.path, input.pathPrefix)
          : `${given.label} (${architecturePlace(node.path, input.pathPrefix)})`,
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
