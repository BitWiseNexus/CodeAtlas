import {
  IMPACT_DEFAULT_DEPTH,
  IMPACT_MAX_DEPTH,
  IMPACT_MAX_PATHS,
  impactChain,
  impactPathSchema,
  toMermaid,
  type AffectedFile,
  type Impact,
  type ImpactExplanationStatus,
} from '@codeatlas/shared';
import type { ImpactSelection } from '../../lib/api/impact';

/** At most this many affected files are drawn, the nearest first; the list has them all. */
export const IMPACT_DIAGRAM_FILES = 30;

/** Longest path drawn in full; a longer one is shortened from the front. */
const DIAGRAM_PATH_CHARACTERS = 48;

/**
 * What a page address asks for: the changed files (`?path=`, once per file) and how far
 * to follow imports (`?depth=`). Values that are not paths inside the repository are
 * dropped, as are repeats and anything beyond the most files one analysis takes.
 */
export function readSelection(searchParams: URLSearchParams): ImpactSelection {
  const paths: string[] = [];
  for (const value of searchParams.getAll('path')) {
    const parsed = impactPathSchema.safeParse(value);
    if (parsed.success && !paths.includes(parsed.data) && paths.length < IMPACT_MAX_PATHS) {
      paths.push(parsed.data);
    }
  }
  const depth = Number(searchParams.get('depth') ?? IMPACT_DEFAULT_DEPTH);
  return {
    paths,
    maxDepth:
      Number.isInteger(depth) && depth >= 1 && depth <= IMPACT_MAX_DEPTH
        ? depth
        : IMPACT_DEFAULT_DEPTH,
  };
}

/** The address of the impact page for a selection. */
export function impactAddress(repositoryId: string, selection: ImpactSelection): string {
  const params = new URLSearchParams();
  for (const path of selection.paths) {
    params.append('path', path);
  }
  if (selection.maxDepth !== IMPACT_DEFAULT_DEPTH) {
    params.set('depth', String(selection.maxDepth));
  }
  const query = params.toString();
  return `/repos/${repositoryId}/impact${query === '' ? '' : `?${query}`}`;
}

/** Tells two selections apart, whatever order their files were chosen in. */
export function selectionKey(selection: ImpactSelection): string {
  return JSON.stringify([[...selection.paths].sort(), selection.maxDepth]);
}

function count(value: number, one: string, many: string): string {
  return `${value.toLocaleString()} ${value === 1 ? one : many}`;
}

/** How a directory is called; the root has no path. */
export function moduleName(path: string): string {
  return path === '' ? '(repository root)' : path;
}

/** The heading of the files at one distance. */
export function distanceLabel(distance: number): string {
  return distance === 1 ? 'Import a changed file directly' : `${distance} imports away`;
}

/** "8 files may be affected, in 4 directories, up to 3 imports away." */
export function impactSummary(
  impact: Pick<Impact, 'changed' | 'affectedCount' | 'distances' | 'modules' | 'maxDepth'>,
): string {
  if (impact.changed.length === 0) {
    return 'None of the chosen paths is a file of the index, so there is nothing to follow.';
  }
  if (impact.affectedCount === 0) {
    return `No other file imports ${impact.changed.length === 1 ? 'this file' : 'these files'}, as far as the index can tell.`;
  }
  const farthest = impact.distances.at(-1)?.distance ?? 1;
  return `${count(impact.affectedCount, 'file', 'files')} may be affected, in ${count(impact.modules.length, 'directory', 'directories')}, ${
    farthest === 1 ? 'all importing a changed file directly' : `up to ${farthest} imports away`
  }.`;
}

export interface AffectedGroup {
  distance: number;
  /** How many of the listed files are at this distance. */
  files: number;
  /** By directory path. */
  modules: { path: string; files: AffectedFile[] }[];
}

/** The listed files by distance, and within a distance by directory. */
export function groupAffected(affected: readonly AffectedFile[]): AffectedGroup[] {
  const groups = new Map<number, Map<string, AffectedFile[]>>();
  for (const entry of affected) {
    let modules = groups.get(entry.distance);
    if (modules === undefined) {
      modules = new Map();
      groups.set(entry.distance, modules);
    }
    const list = modules.get(entry.module);
    if (list === undefined) {
      modules.set(entry.module, [entry]);
    } else {
      list.push(entry);
    }
  }
  return [...groups]
    .sort(([a], [b]) => a - b)
    .map(([distance, modules]) => ({
      distance,
      files: [...modules.values()].reduce((sum, list) => sum + list.length, 0),
      modules: [...modules]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([path, files]) => ({ path, files })),
    }));
}

/**
 * The way from an affected file to a changed one as paths: the file itself, each file it
 * goes through, and the changed file last.
 */
export function chainPaths(
  entry: AffectedFile,
  affected: ReadonlyMap<string, AffectedFile>,
): string[] {
  return [entry.file.path, ...impactChain(entry, affected).map((step) => step.file.path)];
}

/** "imports format, makeId from ../core/util" in parts, for the line under a file. */
export function importText(via: AffectedFile['via']): string {
  const from = via.specifiers.join(', ');
  if (via.importedNames.length === 0) {
    return `imports ${from}`;
  }
  const shown = via.importedNames.slice(0, 6).join(', ');
  const more = via.importedNames.length - 6;
  return `imports ${shown}${more > 0 ? ` and ${more} more` : ''} from ${from}`;
}

/** "Uses format (call), makeId (call)", or `null` when no use could be followed. */
export function usesText(entry: Pick<AffectedFile, 'uses' | 'useCount'>): string | null {
  if (entry.uses.length === 0) {
    return null;
  }
  const names = entry.uses.map((use) => `${use.name} (${use.kind.replace('_', ' ')})`).join(', ');
  const more = entry.useCount - entry.uses.length;
  return `Uses ${names}${more > 0 ? ` and ${more} more` : ''}`;
}

/** A path short enough to draw: its end is what tells files apart. */
export function diagramPath(path: string): string {
  if (path.length <= DIAGRAM_PATH_CHARACTERS) {
    return path;
  }
  const segments = path.split('/');
  let short = segments.pop() ?? path;
  while (segments.length > 0) {
    const next = `${segments.at(-1) ?? ''}/${short}`;
    if (next.length + 2 > DIAGRAM_PATH_CHARACTERS) {
      break;
    }
    short = next;
    segments.pop();
  }
  // Nothing in front of it was left out: the path is one long name.
  return segments.length === 0 ? short : `…/${short}`;
}

export interface ImpactDiagram {
  mermaid: string;
  /** Affected files drawn, and how many there are in the list. */
  shown: number;
  listed: number;
}

/**
 * The changed files and the nearest affected files as a diagram: one box per file,
 * grouped by distance, with an arrow from each file to the one it reaches the change
 * through. Arrows therefore point the way imports do.
 */
export function impactDiagram(impact: Pick<Impact, 'changed' | 'affected'>): ImpactDiagram {
  const drawn = impact.affected.slice(0, IMPACT_DIAGRAM_FILES);
  const groups = [
    { label: 'Changed', nodes: impact.changed.map((file) => file.id) },
    ...groupAffected(drawn).map((group) => ({
      label: distanceLabel(group.distance),
      nodes: group.modules.flatMap((module) => module.files.map((entry) => entry.file.id)),
    })),
  ];
  return {
    mermaid: toMermaid({
      nodes: [
        ...impact.changed.map((file) => ({ id: file.id, label: diagramPath(file.path) })),
        ...drawn.map((entry) => ({ id: entry.file.id, label: diagramPath(entry.file.path) })),
      ],
      edges: drawn.map((entry) => ({
        source: entry.file.id,
        target: entry.via.file.id,
        weight: 1,
      })),
      groups,
    }),
    shown: drawn.length,
    listed: impact.affected.length,
  };
}

/**
 * Why there is no account by an AI model, in the user's terms; `null` when there is one,
 * none was asked for, or none is needed.
 */
export function explanationNote(status: ImpactExplanationStatus): string | null {
  switch (status) {
    case 'generated':
    case 'not_requested':
    case 'not_needed':
      return null;
    case 'no_ai':
      return 'This server has no AI key, so the result cannot be explained. The list below does not need one.';
    case 'no_consent':
      return 'This repository is private, and AI processing has not been agreed to for it. Nothing about it was sent to the AI service.';
    case 'quota_exhausted':
      return 'The AI quota is used up for now, so the result could not be explained. Try again later; the list below does not depend on it.';
    case 'invalid_output':
      return 'The AI’s answer did not fit the result, so it is not shown. You can ask once more.';
    case 'unavailable':
      return 'The AI service could not be reached. You can try again.';
  }
}

/** Whether asking again could give an account. */
export function explanationCanBeRetried(status: ImpactExplanationStatus): boolean {
  return status === 'quota_exhausted' || status === 'invalid_output' || status === 'unavailable';
}
