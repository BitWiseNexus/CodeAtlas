import type { SearchMatch } from '@codeatlas/shared';
import type { Prisma, ReferenceKind, ReferenceResolution } from '../../generated/prisma/client.js';
import type { Db } from '../../lib/db.js';
import type { FusedResult } from '../search/fusion.js';

/** How many of the best search results a question starts from. */
export const SEED_COUNT = 12;
/** How many of those are followed through the graph. */
export const EXPANDED_SEEDS = 5;
/** What a chunk reached through the graph scores, relative to the seed it was reached from. */
export const EXPANSION_DISCOUNT = 0.5;
/** Most callers, callees, importing and imported files taken per seed, each. */
const NEIGHBOURS_PER_SEED = 3;
/** Rows read per kind of edge before they are picked from: a bound, not a choice. */
const EDGE_ROWS = 300;

/** Why a chunk that is not a seed was added. */
export type ExpansionReason = 'class' | 'callee' | 'caller' | 'imported' | 'importer';

/** A chunk that may go into the context, with what is needed to cite and rank it. */
export interface Candidate {
  chunkId: string;
  fileId: string;
  path: string;
  startLine: number;
  endLine: number;
  content: string;
  tokenEstimate: number;
  symbolId: string | null;
  /** The qualified name of the symbol the chunk belongs to. */
  symbolName: string | null;
  score: number;
  /** A seed: found by search, not reached through the graph. */
  primary: boolean;
  /** Seeds only: how search found it. */
  matchedBy: SearchMatch[];
  /** Expanded chunks only: the first reason it was added for. */
  via: ExpansionReason | null;
}

const CHUNK_FIELDS = {
  id: true,
  fileId: true,
  chunkType: true,
  content: true,
  startLine: true,
  endLine: true,
  tokenEstimate: true,
  symbolId: true,
  file: { select: { path: true } },
  symbol: { select: { qualifiedName: true, kind: true, parentSymbolId: true } },
} as const satisfies Prisma.CodeChunkSelect;

type ChunkRow = Prisma.CodeChunkGetPayload<{ select: typeof CHUNK_FIELDS }>;

function toCandidate(
  row: ChunkRow,
  score: number,
  primary: boolean,
  matchedBy: SearchMatch[],
  via: ExpansionReason | null,
): Candidate {
  return {
    chunkId: row.id,
    fileId: row.fileId,
    path: row.file.path,
    startLine: row.startLine,
    endLine: row.endLine,
    content: row.content,
    tokenEstimate: row.tokenEstimate,
    symbolId: row.symbolId,
    symbolName: row.symbol?.qualifiedName ?? null,
    score,
    primary,
    matchedBy,
    via,
  };
}

/** Takes at most `count` values per key, in the order given. */
function takePerKey<T>(rows: readonly T[], key: (row: T) => string, count: number): T[] {
  const taken = new Map<string, number>();
  return rows.filter((row) => {
    const seen = taken.get(key(row)) ?? 0;
    taken.set(key(row), seen + 1);
    return seen < count;
  });
}

/**
 * The chunk that stands for each symbol: its own first chunk, or, for a symbol without one
 * (a method of a class small enough to be one chunk), the chunk its first line is in.
 */
async function chunksOfSymbols(
  db: Db,
  repositoryId: string,
  symbolIds: readonly string[],
): Promise<Map<string, ChunkRow>> {
  const found = new Map<string, ChunkRow>();
  if (symbolIds.length === 0) {
    return found;
  }
  const own = await db.codeChunk.findMany({
    where: { repositoryId, symbolId: { in: [...symbolIds] } },
    orderBy: [{ startLine: 'asc' }, { id: 'asc' }],
    select: CHUNK_FIELDS,
  });
  for (const row of own) {
    if (row.symbolId !== null && !found.has(row.symbolId)) {
      found.set(row.symbolId, row);
    }
  }
  const missing = symbolIds.filter((id) => !found.has(id));
  if (missing.length > 0) {
    const symbols = await db.codeSymbol.findMany({
      where: { repositoryId, id: { in: missing } },
      select: { id: true, fileId: true, startLine: true },
    });
    for (const symbol of symbols) {
      const containing = await db.codeChunk.findFirst({
        where: {
          repositoryId,
          fileId: symbol.fileId,
          startLine: { lte: symbol.startLine },
          endLine: { gte: symbol.startLine },
        },
        orderBy: [{ startLine: 'asc' }, { id: 'asc' }],
        select: CHUNK_FIELDS,
      });
      if (containing !== null) {
        found.set(symbol.id, containing);
      }
    }
  }
  return found;
}

/** A range of lines of one file: a chunk or a source. */
export interface LineRange {
  fileId: string;
  startLine: number;
  endLine: number;
}

/** A symbol and where it starts. */
export interface SymbolPlace {
  id: string;
  fileId: string;
  qualifiedName: string;
  startLine: number;
}

/** The symbols that start inside any of the ranges. */
async function symbolsWithin(
  db: Db,
  repositoryId: string,
  ranges: readonly LineRange[],
): Promise<SymbolPlace[]> {
  if (ranges.length === 0) {
    return [];
  }
  const symbols = await db.codeSymbol.findMany({
    where: { repositoryId, fileId: { in: [...new Set(ranges.map((range) => range.fileId))] } },
    orderBy: [{ startLine: 'asc' }, { endLine: 'desc' }, { id: 'asc' }],
    select: { id: true, fileId: true, qualifiedName: true, startLine: true },
  });
  return symbols.filter((symbol) =>
    ranges.some(
      (range) =>
        range.fileId === symbol.fileId &&
        symbol.startLine >= range.startLine &&
        symbol.startLine <= range.endLine,
    ),
  );
}

/** The first `module_preamble` chunk of each file: its imports. */
async function preamblesOf(
  db: Db,
  repositoryId: string,
  fileIds: readonly string[],
): Promise<Map<string, ChunkRow>> {
  const found = new Map<string, ChunkRow>();
  if (fileIds.length === 0) {
    return found;
  }
  const rows = await db.codeChunk.findMany({
    where: { repositoryId, fileId: { in: [...fileIds] }, chunkType: 'module_preamble' },
    orderBy: [{ startLine: 'asc' }, { id: 'asc' }],
    select: CHUNK_FIELDS,
  });
  for (const row of rows) {
    if (!found.has(row.fileId)) {
      found.set(row.fileId, row);
    }
  }
  return found;
}

/**
 * The seeds and what the graph connects them to (`AI_AND_RAG.md` §5 step 4). For each of
 * the first five seeds:
 *
 * - a method pulls in the header of its class;
 * - a seed that belongs to a symbol pulls in up to three symbols it uses and up to three
 *   that use it, through resolved references, the surest first (resolved through an
 *   import, then in the same file, then by name alone);
 * - a seed made of a file's imports (`module_preamble`) pulls in the imports of up to
 *   three files it imports and three files that import it.
 *
 * A chunk reached this way scores half of its seed's score; reached from two seeds, the
 * better of the two. Expansion is not limited to the question's scope: what scoped code
 * calls is part of understanding it. Every query includes the repository.
 */
export async function retrieveCandidates(
  db: Db,
  repositoryId: string,
  seeds: readonly FusedResult[],
): Promise<Candidate[]> {
  const seedRows = await db.codeChunk.findMany({
    where: { repositoryId, id: { in: seeds.map((seed) => seed.id) } },
    select: CHUNK_FIELDS,
  });
  const rowsById = new Map(seedRows.map((row) => [row.id, row]));
  const candidates = new Map<string, Candidate>();
  for (const seed of seeds) {
    const row = rowsById.get(seed.id);
    if (row !== undefined) {
      candidates.set(row.id, toCandidate(row, seed.score, true, seed.matchedBy, null));
    }
  }

  const followed = seeds
    .slice(0, EXPANDED_SEEDS)
    .map((seed) => ({ seed, row: rowsById.get(seed.id) }))
    .filter((entry): entry is { seed: FusedResult; row: ChunkRow } => entry.row !== undefined);

  /** Wanted chunks, by what leads to them, with the score they would get. */
  const wantedSymbols: { symbolId: string; score: number; via: ExpansionReason }[] = [];
  const wantedPreambles: { fileId: string; score: number; via: ExpansionReason }[] = [];

  const discounted = (seed: FusedResult) => seed.score * EXPANSION_DISCOUNT;
  // The symbols of a seed: the one it belongs to, and every one that starts inside it (the
  // methods of a class that is one chunk). Each is followed for the best seed it is in.
  const inside = await symbolsWithin(
    db,
    repositoryId,
    followed.map(({ row }) => row),
  );
  const seedOfSymbol = new Map<string, FusedResult>();
  for (const { seed, row } of followed) {
    const ids = [
      ...(row.symbolId === null ? [] : [row.symbolId]),
      ...inside
        .filter(
          (symbol) =>
            symbol.fileId === row.fileId &&
            symbol.startLine >= row.startLine &&
            symbol.startLine <= row.endLine,
        )
        .map((symbol) => symbol.id),
    ];
    for (const id of ids) {
      if (!seedOfSymbol.has(id)) {
        seedOfSymbol.set(id, seed);
      }
    }
    if (row.symbol?.kind === 'method' && row.symbol.parentSymbolId !== null) {
      wantedSymbols.push({
        symbolId: row.symbol.parentSymbolId,
        score: discounted(seed),
        via: 'class',
      });
    }
  }
  const seedScoreOfSymbol = (symbolId: string | null) =>
    seedOfSymbol.get(symbolId ?? '')?.score ?? 0;
  const seedIdOfSymbol = (symbolId: string | null) => seedOfSymbol.get(symbolId ?? '')?.id ?? '';

  const seedSymbolIds = [...seedOfSymbol.keys()];
  if (seedSymbolIds.length > 0) {
    // Enum order is declaration order: resolved through an import first.
    const [uses, usedBy] = await Promise.all([
      db.symbolReference.findMany({
        where: {
          repositoryId,
          sourceSymbolId: { in: seedSymbolIds },
          targetSymbolId: { not: null },
        },
        orderBy: [{ resolution: 'asc' }, { line: 'asc' }, { id: 'asc' }],
        take: EDGE_ROWS,
        select: { sourceSymbolId: true, targetSymbolId: true, resolution: true },
      }),
      db.symbolReference.findMany({
        where: {
          repositoryId,
          targetSymbolId: { in: seedSymbolIds },
          sourceSymbolId: { not: null },
        },
        orderBy: [{ resolution: 'asc' }, { line: 'asc' }, { id: 'asc' }],
        take: EDGE_ROWS,
        select: { sourceSymbolId: true, targetSymbolId: true, resolution: true },
      }),
    ]);
    // Uses within the seeds themselves lead nowhere new.
    const usable = (edge: {
      resolution: ReferenceResolution;
      sourceSymbolId: string | null;
      targetSymbolId: string | null;
    }) =>
      edge.resolution !== 'unresolved' &&
      !(seedOfSymbol.has(edge.sourceSymbolId ?? '') && seedOfSymbol.has(edge.targetSymbolId ?? ''));
    const callees = takePerKey(
      takePerKey(
        uses.filter(usable),
        (edge) => `${seedIdOfSymbol(edge.sourceSymbolId)}>${edge.targetSymbolId ?? ''}`,
        1,
      ),
      (edge) => seedIdOfSymbol(edge.sourceSymbolId),
      NEIGHBOURS_PER_SEED,
    );
    for (const edge of callees) {
      wantedSymbols.push({
        symbolId: edge.targetSymbolId ?? '',
        score: seedScoreOfSymbol(edge.sourceSymbolId) * EXPANSION_DISCOUNT,
        via: 'callee',
      });
    }
    const callers = takePerKey(
      takePerKey(
        usedBy.filter(usable),
        (edge) => `${edge.sourceSymbolId ?? ''}>${seedIdOfSymbol(edge.targetSymbolId)}`,
        1,
      ),
      (edge) => seedIdOfSymbol(edge.targetSymbolId),
      NEIGHBOURS_PER_SEED,
    );
    for (const edge of callers) {
      wantedSymbols.push({
        symbolId: edge.sourceSymbolId ?? '',
        score: seedScoreOfSymbol(edge.targetSymbolId) * EXPANSION_DISCOUNT,
        via: 'caller',
      });
    }
  }

  const fileSeeds = followed.filter((entry) => entry.row.chunkType === 'module_preamble');
  if (fileSeeds.length > 0) {
    const seedFileIds = fileSeeds.map((entry) => entry.row.fileId);
    const [imports, importers] = await Promise.all([
      db.fileDependency.findMany({
        where: { repositoryId, sourceFileId: { in: seedFileIds }, targetFileId: { not: null } },
        orderBy: [{ line: 'asc' }, { id: 'asc' }],
        take: EDGE_ROWS,
        select: { sourceFileId: true, targetFileId: true },
      }),
      db.fileDependency.findMany({
        where: { repositoryId, targetFileId: { in: seedFileIds } },
        orderBy: [{ source: { path: 'asc' } }, { id: 'asc' }],
        take: EDGE_ROWS,
        select: { sourceFileId: true, targetFileId: true },
      }),
    ]);
    for (const { seed, row } of fileSeeds) {
      const imported = [
        ...new Set(
          imports
            .filter((edge) => edge.sourceFileId === row.fileId && edge.targetFileId !== row.fileId)
            .map((edge) => edge.targetFileId ?? ''),
        ),
      ].slice(0, NEIGHBOURS_PER_SEED);
      const importing = [
        ...new Set(
          importers
            .filter((edge) => edge.targetFileId === row.fileId && edge.sourceFileId !== row.fileId)
            .map((edge) => edge.sourceFileId),
        ),
      ].slice(0, NEIGHBOURS_PER_SEED);
      for (const fileId of imported) {
        wantedPreambles.push({ fileId, score: discounted(seed), via: 'imported' });
      }
      for (const fileId of importing) {
        wantedPreambles.push({ fileId, score: discounted(seed), via: 'importer' });
      }
    }
  }

  const [symbolChunks, preambles] = await Promise.all([
    chunksOfSymbols(db, repositoryId, [...new Set(wantedSymbols.map((want) => want.symbolId))]),
    preamblesOf(db, repositoryId, [...new Set(wantedPreambles.map((want) => want.fileId))]),
  ]);
  const add = (row: ChunkRow | undefined, score: number, via: ExpansionReason) => {
    if (row === undefined) {
      return;
    }
    const existing = candidates.get(row.id);
    if (existing === undefined) {
      candidates.set(row.id, toCandidate(row, score, false, [], via));
    } else if (!existing.primary && score > existing.score) {
      existing.score = score;
    }
  };
  for (const want of wantedSymbols) {
    add(symbolChunks.get(want.symbolId), want.score, want.via);
  }
  for (const want of wantedPreambles) {
    add(preambles.get(want.fileId), want.score, want.via);
  }

  return [...candidates.values()];
}

/** A use of one symbol by another, both of them in the context. */
export interface SymbolEdge {
  sourceSymbolId: string;
  targetSymbolId: string;
  kind: ReferenceKind;
  resolution: ReferenceResolution;
}

/** The files that import one file. */
export interface ImporterList {
  fileId: string;
  importers: string[];
  /** Importers left out of `importers`. */
  more: number;
}

/** Most importing files named per file. */
const IMPORTERS_NAMED = 5;

export interface Relationships {
  /** The symbols that start inside the sources. */
  places: SymbolPlace[];
  /** Uses of one of those symbols by another. */
  edges: SymbolEdge[];
  /** For each file of the sources that something imports: what imports it. */
  importers: ImporterList[];
}

/**
 * What the graph says about the code in the context: which of its symbols use which, and
 * which files import its files. Read from the index, never from the model.
 */
export async function readRelationships(
  db: Db,
  repositoryId: string,
  sources: readonly LineRange[],
): Promise<Relationships> {
  const places = await symbolsWithin(db, repositoryId, sources);
  const symbolIds = places.map((place) => place.id);
  const fileIds = [...new Set(sources.map((source) => source.fileId))];
  const [references, dependencies] = await Promise.all([
    symbolIds.length < 2
      ? []
      : db.symbolReference.findMany({
          where: {
            repositoryId,
            sourceSymbolId: { in: [...symbolIds] },
            targetSymbolId: { in: [...symbolIds] },
            resolution: { not: 'unresolved' },
          },
          orderBy: [{ resolution: 'asc' }, { line: 'asc' }, { id: 'asc' }],
          take: EDGE_ROWS,
          select: { sourceSymbolId: true, targetSymbolId: true, kind: true, resolution: true },
        }),
    fileIds.length === 0
      ? []
      : db.fileDependency.findMany({
          where: { repositoryId, targetFileId: { in: [...fileIds] } },
          orderBy: [{ source: { path: 'asc' } }, { id: 'asc' }],
          take: EDGE_ROWS,
          select: { targetFileId: true, sourceFileId: true, source: { select: { path: true } } },
        }),
  ]);

  const edges: SymbolEdge[] = [];
  const seen = new Set<string>();
  for (const reference of references) {
    const source = reference.sourceSymbolId ?? '';
    const target = reference.targetSymbolId ?? '';
    const key = `${source}>${target}>${reference.kind}`;
    if (source === target || seen.has(key)) {
      continue;
    }
    seen.add(key);
    edges.push({
      sourceSymbolId: source,
      targetSymbolId: target,
      kind: reference.kind,
      resolution: reference.resolution,
    });
  }

  const importers: ImporterList[] = [];
  for (const fileId of fileIds) {
    const paths = [
      ...new Set(
        dependencies
          .filter((row) => row.targetFileId === fileId && row.sourceFileId !== fileId)
          .map((row) => row.source.path),
      ),
    ];
    if (paths.length > 0) {
      importers.push({
        fileId,
        importers: paths.slice(0, IMPORTERS_NAMED),
        more: Math.max(0, paths.length - IMPORTERS_NAMED),
      });
    }
  }
  return { places, edges, importers };
}
