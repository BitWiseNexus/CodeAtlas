import type {
  ChunkType,
  ParseStatus,
  ReferenceKind,
  ReferenceResolution,
  SymbolKind,
} from '@codeatlas/shared';
import { skipReasonLabel } from '../indexing/labels';

const SYMBOL_KIND_LABELS: Record<SymbolKind, string> = {
  function: 'function',
  method: 'method',
  class: 'class',
  interface: 'interface',
  type_alias: 'type',
  enum: 'enum',
  variable: 'variable',
  module: 'namespace',
};

const CHUNK_TYPE_LABELS: Record<ChunkType, string> = {
  function: 'Function',
  method: 'Method',
  class: 'Class',
  class_header: 'Class header',
  module_preamble: 'Imports and setup',
  block: 'Block',
  doc: 'Documentation',
  text: 'Text',
};

const REFERENCE_KIND_LABELS: Record<ReferenceKind, string> = {
  call: 'call',
  instantiate: 'new',
  extends: 'extends',
  implements: 'implements',
  type_ref: 'type',
};

const RESOLUTION_LABELS: Record<ReferenceResolution, string> = {
  import_resolved: 'Found by following the imports',
  same_file: 'Defined in the same file',
  name_match: 'Matched by name only: the one exported symbol with this name',
  unresolved: 'Not found in this repository',
};

/** How a name is used, in a word. */
export function referenceKindLabel(kind: ReferenceKind): string {
  return REFERENCE_KIND_LABELS[kind];
}

/** How certain it is what a name stands for, as a sentence. */
export function resolutionLabel(resolution: ReferenceResolution): string {
  return RESOLUTION_LABELS[resolution];
}

export function symbolKindLabel(kind: SymbolKind): string {
  return SYMBOL_KIND_LABELS[kind];
}

export function chunkTypeLabel(type: ChunkType): string {
  return CHUNK_TYPE_LABELS[type];
}

/** How a file was indexed, in a few words. */
export function parseStatusText(parseStatus: ParseStatus, skipReason: string | null): string {
  switch (parseStatus) {
    case 'parsed':
      return 'Parsed';
    case 'fallback':
      return 'Indexed as text';
    case 'skipped':
      return skipReason === null ? 'Not indexed' : `Not indexed: ${skipReasonLabel(skipReason)}`;
    case 'pending':
      return 'Waiting to be indexed';
    case 'error':
      return 'Could not be indexed';
  }
}

/** `1 line`, `12 lines`. */
export function lineCountText(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? 'line' : 'lines'}`;
}

export interface LineRange {
  startLine: number;
  endLine: number;
}

/**
 * Lines to set apart, from the address: `12-30`, or `12` for one line (how a chat citation
 * links them). `null` for anything else.
 */
export function parseLineRange(value: string | null): LineRange | null {
  const match = value === null ? null : /^(\d{1,7})(?:-(\d{1,7}))?$/.exec(value);
  if (match === null) {
    return null;
  }
  const startLine = Number(match[1]);
  const endLine = match[2] === undefined ? startLine : Number(match[2]);
  return startLine >= 1 && endLine >= startLine ? { startLine, endLine } : null;
}

/** The directories above a file, outermost first: `a/b/c.ts` gives `a`, `a/b`. */
export function ancestorDirectories(path: string): string[] {
  const parts = path.split('/').slice(0, -1);
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
}
