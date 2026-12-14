import {
  defaultArchitectureLabel,
  directoryPathSchema,
  mermaidNodeKey,
  toMermaid,
  type AnalysisRun,
  type ArchitectureGroup,
  type ArchitectureNode,
  type ArchitectureShape,
  type ExternalPackageSummary,
  type GraphEdge,
  type LabellingOutcome,
} from '@codeatlas/shared';
import type { StoredDiagram } from '../../lib/api/architecture';

/** What the page shows of a diagram, whether it was stored or drawn on the fly. */
export interface DiagramView {
  /** `stored`: drawn by an analysis and kept. `live`: drawn now from the dependency graph. */
  source: 'stored' | 'live';
  pathPrefix: string;
  mermaid: string;
  depth: number;
  nodes: ArchitectureNode[];
  edges: GraphEdge[];
  groups: ArchitectureGroup[];
  /** Null for a live diagram: the dependency graph does not list packages. */
  externalPackages: ExternalPackageSummary[] | null;
  truncated: boolean;
  narrative: string | null;
}

/**
 * The directory a page address asks for (`?path=`), without slashes around it; the empty
 * string is the whole repository. An address that is not a path inside the repository
 * gives `null`.
 */
export function readDirectory(value: string | null): string | null {
  const parsed = directoryPathSchema.safeParse(value ?? '');
  return parsed.success ? parsed.data : null;
}

/** The address of the diagram of `pathPrefix`. */
export function architecturePath(repositoryId: string, pathPrefix: string): string {
  const base = `/repos/${repositoryId}/architecture`;
  return pathPrefix === '' ? base : `${base}?path=${encodeURIComponent(pathPrefix)}`;
}

export function storedView({ artifact, data }: StoredDiagram): DiagramView {
  return {
    source: 'stored',
    pathPrefix: data.pathPrefix,
    mermaid: artifact.content,
    depth: data.depth,
    nodes: data.nodes,
    edges: data.edges,
    groups: data.groups,
    externalPackages: data.externalPackages,
    truncated: data.truncated,
    narrative: data.narrative,
  };
}

/** A diagram of the directories by path, drawn exactly as an unlabelled stored one. */
export function liveView(shape: ArchitectureShape, pathPrefix: string): DiagramView {
  const nodes = shape.nodes.map((node, index) => ({
    key: mermaidNodeKey(index),
    path: node.path,
    label: defaultArchitectureLabel(node.path, pathPrefix),
    name: null,
    description: null,
    fileCount: node.fileCount,
    incoming: node.incoming,
    outgoing: node.outgoing,
  }));
  return {
    source: 'live',
    pathPrefix,
    mermaid: toMermaid({
      nodes: nodes.map((node) => ({ id: node.path, label: node.label })),
      edges: shape.edges,
    }),
    depth: shape.depth,
    nodes,
    edges: shape.edges,
    groups: [],
    externalPackages: null,
    truncated: shape.truncated,
    narrative: null,
  };
}

function count(value: number, one: string, many: string): string {
  return `${value.toLocaleString()} ${value === 1 ? one : many}`;
}

/** "5 directories and 2 imports between them", for the caption and for screen readers. */
export function diagramSummary(view: Pick<DiagramView, 'nodes' | 'edges'>): string {
  const imports = view.edges.reduce((sum, edge) => sum + edge.weight, 0);
  return `${count(view.nodes.length, 'directory', 'directories')} and ${count(imports, 'import', 'imports')} between them`;
}

/** The steps from the whole repository down to `pathPrefix`, each with its own path. */
export function breadcrumbs(pathPrefix: string): { name: string; path: string }[] {
  const segments = pathPrefix === '' ? [] : pathPrefix.split('/');
  return segments.map((name, index) => ({ name, path: segments.slice(0, index + 1).join('/') }));
}

/** The directory an architecture run draws; the empty string is the whole repository. */
export function runDirectory(run: Pick<AnalysisRun, 'scope'>): string {
  return run.scope?.pathPrefix ?? '';
}

/** How a directory is called in a sentence. */
export function directoryName(pathPrefix: string): string {
  return pathPrefix === '' ? 'the whole repository' : pathPrefix;
}

/**
 * Why a stored diagram shows paths only, in the user's terms, or `null` when it has names
 * (or is too small to need any).
 */
export function labellingNote(outcome: LabellingOutcome): string | null {
  switch (outcome) {
    case 'labelled':
    case 'not_needed':
      return null;
    case 'no_ai':
      return 'This server has no AI key, so the directories are shown by path only.';
    case 'no_consent':
      return 'This repository is private, and AI processing has not been agreed to for it, so the directories are shown by path only. Nothing about it was sent to the AI service.';
    case 'quota_exhausted':
      return 'Today’s AI quota was used up when this diagram was drawn, so the directories are shown by path only. Draw it again later to add names.';
    case 'invalid_output':
      return 'The AI’s answer did not fit the diagram, so the directories are shown by path only. Draw it again to ask once more.';
    case 'unavailable':
      return 'The AI service could not be reached when this diagram was drawn, so the directories are shown by path only. Draw it again to add names.';
  }
}

/** Whether drawing an unlabelled diagram again could give it names. */
export function labellingCanBeRetried(outcome: LabellingOutcome): boolean {
  return outcome !== 'labelled' && outcome !== 'not_needed';
}
