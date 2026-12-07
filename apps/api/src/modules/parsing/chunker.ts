import { createHash } from 'node:crypto';
import type { Extraction, ExtractedSymbol, LineRange, Statement, Unit } from './extract.js';

/**
 * The version of everything that is derived from a file by parsing it: symbols, chunks,
 * and its imports and uses of names. Bump when a change alters any of them for unchanged
 * source: repositories indexed with another version have every file parsed again.
 *
 * 3: nothing about chunks changed; files indexed before the dependency graph existed have
 * no imports or references stored, and are parsed once more to get them.
 */
export const CHUNKER_VERSION = 3;

export type ChunkType =
  'function' | 'method' | 'class' | 'class_header' | 'module_preamble' | 'block' | 'doc' | 'text';

export interface ChunkDraft {
  chunkType: ChunkType;
  /** 1-based, inclusive. `content` is exactly these lines of the file. */
  startLine: number;
  endLine: number;
  /** Index into the file's symbols, when the chunk belongs to one. */
  symbol: number | null;
  contextHeader: string;
  content: string;
  tokenEstimate: number;
  contentHash: string;
}

/** A chunk before its text is cut out: a line range with a type. */
export interface Piece extends LineRange {
  type: ChunkType;
  symbol: number | null;
  /** Extra header lines, without the comment marker. */
  notes?: string[];
}

/** A class up to this size is one chunk; a larger one is split into header and methods. */
const SMALL_CLASS_TOKENS = 400;
/** A function, method or other statement beyond this size is cut along its own statements. */
const MAX_FUNCTION_TOKENS = 1500;
/** Small neighbours are merged up to this size; split functions are cut into pieces of it. */
const TARGET_MAX_TOKENS = 800;
/** A declaration smaller than this does not get a chunk of its own if it has small neighbours. */
const TARGET_MIN_TOKENS = 150;
/** No chunk is longer than this unless a single line is: about 6,000 tokens. */
export const MAX_CHUNK_CHARACTERS = 24_000;

const USES_LIMIT = 15;
const MEMBERS_LIMIT = 1000;

/** Tokens are estimated, never counted: four characters to a token. */
export function estimateTokens(characters: number): number {
  return Math.ceil(characters / 4);
}

/** The lines of a file, with the size of any range of them at hand. */
export class LineIndex {
  readonly lines: readonly string[];
  private readonly offsets: number[];

  constructor(text: string) {
    const lines = text === '' ? [] : text.split('\n');
    // A final line break ends the last line; it does not start another.
    if (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    this.lines = lines;
    this.offsets = [0];
    for (const line of lines) {
      this.offsets.push((this.offsets[this.offsets.length - 1] ?? 0) + line.length + 1);
    }
  }

  get count(): number {
    return this.lines.length;
  }

  /** Characters in the lines `start` to `end`, including the line breaks between them. */
  characters(start: number, end: number): number {
    if (end < start) {
      return 0;
    }
    return (this.offsets[end] ?? 0) - (this.offsets[start - 1] ?? 0) - 1;
  }

  tokens(start: number, end: number): number {
    return estimateTokens(this.characters(start, end));
  }

  text(start: number, end: number): string {
    return this.lines.slice(start - 1, end).join('\n');
  }
}

/**
 * Makes the pieces cover every line exactly once: a gap between two pieces (blank lines,
 * a closing brace) goes to the piece before it, and anything before the first piece to
 * that piece.
 */
export function closeGaps(pieces: Piece[], lineCount: number): Piece[] {
  if (lineCount === 0) {
    return [];
  }
  const closed: Piece[] = [];
  for (const piece of pieces) {
    const previous = closed[closed.length - 1];
    const end = Math.min(piece.endLine, lineCount);
    let start = piece.startLine;
    if (previous === undefined) {
      start = 1;
    } else if (start <= previous.endLine) {
      start = previous.endLine + 1;
    }
    if (end < start) {
      continue; // swallowed by the piece before it
    }
    if (previous !== undefined) {
      previous.endLine = start - 1;
    }
    closed.push({ ...piece, startLine: start, endLine: end });
  }
  const last = closed[closed.length - 1];
  if (last !== undefined) {
    last.endLine = lineCount;
  }
  return closed;
}

/** Cuts a piece that is too long for one chunk into several, at line boundaries. */
export function splitOversized(pieces: readonly Piece[], index: LineIndex): Piece[] {
  const result: Piece[] = [];
  for (const piece of pieces) {
    if (index.characters(piece.startLine, piece.endLine) <= MAX_CHUNK_CHARACTERS) {
      result.push(piece);
      continue;
    }
    // A part of a function or class is no longer the whole of it.
    const type =
      piece.type === 'function' || piece.type === 'method' || piece.type === 'class'
        ? 'block'
        : piece.type;
    let start = piece.startLine;
    while (start <= piece.endLine) {
      let end = start;
      while (end < piece.endLine && index.characters(start, end + 1) <= MAX_CHUNK_CHARACTERS) {
        end += 1;
      }
      result.push({ ...piece, type, startLine: start, endLine: end });
      start = end + 1;
    }
  }
  return result;
}

/** The context every chunk carries: where it is from, and for code what it is and uses. */
function headerOf(path: string, lines: readonly string[]): string {
  return [`File: ${path}`, ...lines].map((line) => `// ${line}`).join('\n');
}

export function materialize(
  path: string,
  index: LineIndex,
  pieces: readonly Piece[],
): ChunkDraft[] {
  return pieces.map((piece) => {
    const content = index.text(piece.startLine, piece.endLine);
    const contextHeader = headerOf(path, piece.notes ?? []);
    return {
      chunkType: piece.type,
      startLine: piece.startLine,
      endLine: piece.endLine,
      symbol: piece.symbol,
      contextHeader,
      content,
      tokenEstimate: estimateTokens(content.length),
      contentHash: createHash('sha256').update(`${contextHeader}\n${content}`).digest('hex'),
    };
  });
}

function isDefinition(unit: Unit): boolean {
  return unit.kind === 'function' || unit.kind === 'class';
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Splits a parsed file into chunks that follow its structure: a function is a chunk, a
 * small class is a chunk, a large class is its header plus one chunk per method, and what
 * lies between (imports, declarations, loose statements) is gathered into chunks of a
 * sensible size. Every line of the file ends up in exactly one chunk.
 */
export function chunkParsed(path: string, index: LineIndex, extraction: Extraction): ChunkDraft[] {
  const { symbols } = extraction;

  /**
   * Cuts the lines `from` to `to` between the given statements into ranges of about the
   * target size, which together cover exactly those lines. A statement that is itself too
   * large is cut along the statements inside it. Returns the one range when there is
   * nothing to gain or no place to cut.
   */
  function cut(from: number, to: number, statements: readonly Statement[] | null): LineRange[] {
    const whole = [{ startLine: from, endLine: to }];
    if (statements === null || index.tokens(from, to) <= MAX_FUNCTION_TOKENS) {
      return whole;
    }
    const inner = statements.filter(
      (statement) => statement.startLine >= from && statement.endLine <= to,
    );
    const only = inner[0];
    if (inner.length === 1 && only !== undefined) {
      // One statement makes up the whole body (a `return` of a large object, a `try`).
      return cut(from, to, only.statements);
    }
    if (inner.length < 2) {
      return whole;
    }

    // The first range carries what precedes the first statement (a signature) and the
    // last one what follows the last (a closing line). Lines between two statements,
    // such as a comment, go with the later one.
    const ranges: LineRange[] = [];
    let start = from;
    let end: number | null = null;
    for (const statement of inner) {
      if (statement.startLine < start) {
        // Shares a line with the statement before it.
        if (statement.endLine >= start) {
          end = Math.max(end ?? 0, statement.endLine);
        }
        continue;
      }
      const large =
        statement.statements !== null &&
        index.tokens(statement.startLine, statement.endLine) > MAX_FUNCTION_TOKENS;
      if (large) {
        // What was gathered so far becomes a range of its own, unless it is too little
        // to stand alone (a signature, a line of set-up): then it leads the first part.
        const alone = end !== null && index.tokens(start, end) >= TARGET_MIN_TOKENS;
        const nested = cut(
          alone && end !== null ? end + 1 : start,
          statement.endLine,
          statement.statements,
        );
        if (nested.length > 1) {
          if (alone && end !== null) {
            ranges.push({ startLine: start, endLine: end });
          }
          ranges.push(...nested);
          start = statement.endLine + 1;
          end = null;
          continue;
        }
      }
      if (end !== null && index.tokens(start, statement.endLine) > TARGET_MAX_TOKENS) {
        ranges.push({ startLine: start, endLine: end });
        start = end + 1;
      }
      end = statement.endLine;
    }

    const last = ranges[ranges.length - 1];
    if (last === undefined) {
      return whole;
    }
    if (end === null) {
      // Nothing but closing lines is left: they stay with the last range.
      last.endLine = to;
    } else {
      ranges.push({ startLine: start, endLine: to });
    }
    return ranges;
  }

  /** Gathers consecutive units that are neither functions nor classes into pieces. */
  function gather(units: readonly Unit[], container: number | null): Piece[] {
    const pieces: Piece[] = [];
    let group: Unit[] = [];

    const emit = () => {
      const first = group[0];
      const last = group[group.length - 1];
      if (first === undefined || last === undefined) {
        return;
      }
      const onlyDeclarations = group.every((unit) => unit.kind === 'declaration');
      let type: ChunkType = 'block';
      let symbol = container;
      if (container === null) {
        type = onlyDeclarations ? 'block' : 'module_preamble';
        symbol = group.length === 1 ? first.symbol : null;
      }
      pieces.push({ type, symbol, startLine: first.startLine, endLine: last.endLine });
      group = [];
    };

    for (const unit of units) {
      const tokens = index.tokens(unit.startLine, unit.endLine);
      if (tokens > MAX_FUNCTION_TOKENS) {
        // Too large for one chunk: a test suite, a route table, a large literal.
        // A few loose lines right before it (imports, say) lead its first part rather
        // than making a chunk of almost nothing; a declaration keeps its parts to itself.
        const first = group[0];
        const led =
          first !== undefined &&
          unit.kind !== 'declaration' &&
          index.tokens(first.startLine, unit.startLine - 1) < TARGET_MIN_TOKENS;
        const ranges = cut(led ? first.startLine : unit.startLine, unit.endLine, unit.statements);
        if (ranges.length > 1) {
          if (led) {
            group = [];
          } else {
            emit();
          }
          const type: ChunkType =
            container === null && unit.kind !== 'declaration' ? 'module_preamble' : 'block';
          const symbol = container ?? unit.symbol;
          pieces.push(...ranges.map((range) => ({ type, symbol, ...range })));
          continue;
        }
      }
      if (unit.kind === 'declaration' && tokens >= TARGET_MIN_TOKENS) {
        // A declaration of some size is a chunk of its own.
        emit();
        group = [unit];
        emit();
        continue;
      }
      const first = group[0];
      if (first !== undefined && index.tokens(first.startLine, unit.endLine) > TARGET_MAX_TOKENS) {
        emit();
      }
      group.push(unit);
    }
    emit();
    return pieces;
  }

  function functionPieces(unit: Unit, inClass: boolean): Piece[] {
    const whole: Piece = {
      type: inClass ? 'method' : 'function',
      symbol: unit.symbol,
      startLine: unit.startLine,
      endLine: unit.endLine,
    };
    const ranges = cut(unit.startLine, unit.endLine, unit.statements);
    if (ranges.length < 2) {
      return [whole];
    }
    // Each part is a `block` of the function; its header repeats the signature.
    return ranges.map((range) => ({ type: 'block' as const, symbol: unit.symbol, ...range }));
  }

  function classPieces(unit: Unit): Piece[] {
    const members = unit.members ?? [];
    const firstDefinition = members.findIndex(isDefinition);
    if (
      index.tokens(unit.startLine, unit.endLine) <= SMALL_CLASS_TOKENS ||
      firstDefinition === -1
    ) {
      return [
        { type: 'class', symbol: unit.symbol, startLine: unit.startLine, endLine: unit.endLine },
      ];
    }

    const pieces: Piece[] = [];
    // The header: the declaration and whatever comes before the first method. The method
    // signatures go into its context, so the header says what the class offers.
    const headerEnd = (members[firstDefinition]?.startLine ?? unit.startLine) - 1;
    if (headerEnd >= unit.startLine) {
      const signatures = symbols
        .filter((symbol) => symbol.parent === unit.symbol && symbol.kind === 'method')
        .map((symbol) => symbol.signature ?? symbol.name);
      let skeleton = signatures.join('; ');
      if (skeleton.length > MEMBERS_LIMIT) {
        skeleton = `${skeleton.slice(0, MEMBERS_LIMIT - 1)}…`;
      }
      pieces.push({
        type: 'class_header',
        symbol: unit.symbol,
        startLine: unit.startLine,
        endLine: headerEnd,
        notes: skeleton === '' ? [] : [`Members: ${skeleton}`],
      });
    }
    pieces.push(...body(members.slice(firstDefinition), unit.symbol));
    return pieces;
  }

  function body(units: readonly Unit[], container: number | null): Piece[] {
    const pieces: Piece[] = [];
    let loose: Unit[] = [];
    const flush = () => {
      pieces.push(...gather(loose, container));
      loose = [];
    };
    for (const unit of units) {
      if (unit.kind === 'function') {
        flush();
        pieces.push(...functionPieces(unit, container !== null));
      } else if (unit.kind === 'class') {
        flush();
        pieces.push(...classPieces(unit));
      } else {
        loose.push(unit);
      }
    }
    flush();
    return pieces;
  }

  let pieces = body(extraction.units, null);
  if (pieces.length === 0 && index.count > 0) {
    pieces = [{ type: 'module_preamble', symbol: null, startLine: 1, endLine: index.count }];
  }
  pieces = splitOversized(closeGaps(pieces, index.count), index);

  const importPatterns = extraction.imports.map(
    (name) => [name, new RegExp(`(?<![\\w$.])${escapeRegExp(name)}(?![\\w$])`)] as const,
  );

  return materialize(
    path,
    index,
    pieces.map((piece) => {
      const symbol: ExtractedSymbol | undefined =
        piece.symbol === null ? undefined : symbols[piece.symbol];
      const notes: string[] = [];
      if (symbol !== undefined) {
        const kind = symbol.kind.replace('_', ' ');
        notes.push(
          `Symbol: ${symbol.qualifiedName} (${symbol.isExported ? `exported ${kind}` : kind})`,
        );
        if (symbol.signature !== null) {
          notes.push(`Signature: ${symbol.signature}`);
        }
      }
      notes.push(...(piece.notes ?? []));

      // What the code in this chunk calls and which imports it touches, as written.
      const uses = new Set<string>();
      for (const callee of extraction.callees) {
        if (callee.line >= piece.startLine && callee.line <= piece.endLine) {
          uses.add(callee.name);
        }
      }
      if (piece.type !== 'module_preamble' && importPatterns.length > 0) {
        const content = index.text(piece.startLine, piece.endLine);
        for (const [name, pattern] of importPatterns) {
          if (pattern.test(content)) {
            uses.add(name);
          }
        }
      }
      if (uses.size > 0) {
        notes.push(`Uses: ${[...uses].slice(0, USES_LIMIT).join(', ')}`);
      }
      return { ...piece, notes };
    }),
  );
}
