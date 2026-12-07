import {
  closeGaps,
  LineIndex,
  materialize,
  MAX_CHUNK_CHARACTERS,
  splitOversized,
  type ChunkDraft,
  type Piece,
} from './chunker.js';

/** Lines per chunk of a file CodeAtlas has no parser for, and how many of them repeat. */
const WINDOW_LINES = 60;
const WINDOW_OVERLAP = 10;

/** Markdown sections are merged up to this size and split beyond it (estimated tokens). */
const SECTION_MAX_TOKENS = 800;
const SECTION_MIN_TOKENS = 150;

const MARKDOWN_EXTENSIONS = new Set(['md', 'mdx', 'markdown']);

export function isMarkdown(path: string): boolean {
  const dot = path.lastIndexOf('.');
  return dot !== -1 && MARKDOWN_EXTENSIONS.has(path.slice(dot + 1).toLowerCase());
}

/**
 * Chunks text without knowing its structure: windows of 60 lines, each starting with the
 * last 10 of the one before, so that nothing is cut off from its surroundings.
 */
export function chunkText(path: string, index: LineIndex): ChunkDraft[] {
  const pieces: Piece[] = [];
  let start = 1;
  while (start <= index.count) {
    let end = Math.min(start + WINDOW_LINES - 1, index.count);
    // Very long lines: take fewer of them rather than exceed what a chunk may hold.
    while (end > start && index.characters(start, end) > MAX_CHUNK_CHARACTERS) {
      end -= 1;
    }
    pieces.push({
      type: 'text',
      symbol: null,
      startLine: start,
      endLine: end,
      notes: [`Lines: ${String(start)}-${String(end)}`],
    });
    if (end === index.count) {
      break;
    }
    start = Math.max(end - WINDOW_OVERLAP + 1, start + 1);
  }
  return materialize(path, index, pieces);
}

interface Section {
  startLine: number;
  endLine: number;
  /** The headings above and including this section's own, outermost first. */
  trail: string[];
}

/** Splits Markdown at its headings; headings inside fenced code blocks do not count. */
function sections(index: LineIndex): Section[] {
  const result: Section[] = [];
  const trail: { level: number; title: string }[] = [];
  let fence: string | null = null;
  let current: Section | null = null;

  index.lines.forEach((line, offset) => {
    const lineNumber = offset + 1;
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch?.[1] !== undefined) {
      const marker = fenceMatch[1].charAt(0);
      if (fence === null) {
        fence = marker;
      } else if (fence === marker) {
        fence = null;
      }
    }
    const heading = fence === null ? /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line) : null;
    if (heading?.[1] !== undefined) {
      const level = heading[1].length;
      while (trail.length > 0 && (trail[trail.length - 1]?.level ?? 0) >= level) {
        trail.pop();
      }
      trail.push({ level, title: (heading[2] ?? '').slice(0, 120) });
      current = {
        startLine: lineNumber,
        endLine: lineNumber,
        trail: trail.map((entry) => entry.title),
      };
      result.push(current);
      return;
    }
    if (current === null) {
      current = { startLine: lineNumber, endLine: lineNumber, trail: [] };
      result.push(current);
    } else {
      current.endLine = lineNumber;
    }
  });
  return result;
}

/** Cuts a long section at blank lines, so paragraphs and code blocks tend to stay whole. */
function splitSection(section: Section, index: LineIndex): Section[] {
  if (index.tokens(section.startLine, section.endLine) <= SECTION_MAX_TOKENS) {
    return [section];
  }
  const parts: Section[] = [];
  let start = section.startLine;
  let lastBlank: number | null = null;
  for (let line = section.startLine; line <= section.endLine; line += 1) {
    if (
      index.tokens(start, line) > SECTION_MAX_TOKENS &&
      lastBlank !== null &&
      lastBlank >= start
    ) {
      parts.push({ ...section, startLine: start, endLine: lastBlank });
      start = lastBlank + 1;
      lastBlank = null;
    }
    if ((index.lines[line - 1] ?? '').trim() === '') {
      lastBlank = line;
    }
  }
  if (start <= section.endLine) {
    parts.push({ ...section, startLine: start, endLine: section.endLine });
  }
  return parts;
}

/** Chunks Markdown by heading: small neighbouring sections share a chunk, long ones are split. */
export function chunkMarkdown(path: string, index: LineIndex): ChunkDraft[] {
  const pieces: Piece[] = [];
  let group: Section[] = [];

  const emit = () => {
    const first = group[0];
    const last = group[group.length - 1];
    if (first !== undefined && last !== undefined) {
      pieces.push({
        type: 'doc',
        symbol: null,
        startLine: first.startLine,
        endLine: last.endLine,
        notes: first.trail.length === 0 ? [] : [`Heading: ${first.trail.join(' > ')}`],
      });
    }
    group = [];
  };

  for (const section of sections(index).flatMap((entry) => splitSection(entry, index))) {
    const first = group[0];
    if (first !== undefined) {
      const merged = index.tokens(first.startLine, section.endLine);
      const groupTokens = index.tokens(first.startLine, section.startLine - 1);
      const sectionTokens = index.tokens(section.startLine, section.endLine);
      // Merge only what is small, and never beyond the size a chunk should have.
      const small = groupTokens < SECTION_MIN_TOKENS || sectionTokens < SECTION_MIN_TOKENS;
      if (!small || merged > SECTION_MAX_TOKENS) {
        emit();
      }
    }
    group.push(section);
  }
  emit();

  return materialize(path, index, splitOversized(closeGaps(pieces, index.count), index));
}
