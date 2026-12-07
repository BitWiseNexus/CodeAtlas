import type {
  DirectoryEntry,
  FileContent,
  FileDetail,
  FileEntry,
  FileTree,
  SymbolDetail,
  SymbolMatch,
  SymbolReference,
  SymbolSearchQuery,
  SymbolSummary,
} from '@codeatlas/shared';
import { hasIndexedContent, SYMBOL_REFERENCE_LIMIT } from '@codeatlas/shared';
import type { CodeSymbol, Prisma } from '../../generated/prisma/client.js';
import type { Db } from '../../lib/db.js';
import { unsupported } from '../../lib/errors.js';

/**
 * Read access to what indexing stored: the file tree, symbols and chunks. Every lookup
 * includes the repository's ID, so an ID that belongs to another repository finds nothing.
 *
 * This file must not import the parser: the API process only reads.
 */
export interface CodeService {
  /** One level of the file tree, or `null` if the repository has no such directory. */
  listDirectory(repositoryId: string, path: string): Promise<FileTree | null>;
  /** A file with its symbol outline and chunk ranges, or `null` if there is no such file. */
  getFile(repositoryId: string, fileId: string): Promise<FileDetail | null>;
  /**
   * A file's text as it was indexed, put back together from its chunks; `null` if there
   * is no such file. Throws `UNSUPPORTED` for a file whose content was not indexed.
   */
  getFileContent(repositoryId: string, fileId: string): Promise<FileContent | null>;
  /** Symbols whose name matches, best matches first. */
  searchSymbols(repositoryId: string, query: SymbolSearchQuery): Promise<SymbolMatch[]>;
  /**
   * A symbol with its file, parent and members, what uses it and what it uses; `null` if
   * there is no such symbol.
   */
  getSymbol(repositoryId: string, symbolId: string): Promise<SymbolDetail | null>;
}

const FILE_ENTRY_FIELDS = {
  id: true,
  path: true,
  language: true,
  sizeBytes: true,
  lineCount: true,
  parseStatus: true,
  skipReason: true,
} as const satisfies Prisma.FileSelect;

const SYMBOL_FILE_FIELDS = {
  id: true,
  path: true,
  language: true,
} as const satisfies Prisma.FileSelect;

/** Parents come before their members: by first line, the longer range first. */
const SOURCE_ORDER = [
  { startLine: 'asc' },
  { endLine: 'desc' },
  { id: 'asc' },
] as const satisfies Prisma.CodeSymbolOrderByWithRelationInput[];

/**
 * The ORM passes `startsWith` and `contains` to `LIKE` as they are, where `%` and `_` are
 * wildcards. Escaped, they stand for themselves.
 */
function literal(text: string): string {
  return text.replace(/[\\%_]/g, (character) => `\\${character}`);
}

function byName(a: { name: string }, b: { name: string }): number {
  const left = a.name.toLowerCase();
  const right = b.name.toLowerCase();
  if (left !== right) {
    return left < right ? -1 : 1;
  }
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function toSymbolSummary(symbol: CodeSymbol): SymbolSummary {
  return {
    id: symbol.id,
    name: symbol.name,
    qualifiedName: symbol.qualifiedName,
    kind: symbol.kind,
    signature: symbol.signature,
    startLine: symbol.startLine,
    endLine: symbol.endLine,
    isExported: symbol.isExported,
    parentSymbolId: symbol.parentSymbolId,
  };
}

export function createCodeService(deps: { db: Db }): CodeService {
  const { db } = deps;

  return {
    async listDirectory(repositoryId, path) {
      const prefix = path === '' ? '' : `${path}/`;
      const rows = await db.file.findMany({
        where: {
          repositoryId,
          ...(prefix === '' ? {} : { path: { startsWith: literal(prefix) } }),
        },
        select: FILE_ENTRY_FIELDS,
      });

      const directories = new Map<string, DirectoryEntry>();
      const files: FileEntry[] = [];
      for (const row of rows) {
        // Belt and braces: the query above already takes the prefix literally.
        if (!row.path.startsWith(prefix)) {
          continue;
        }
        const rest = row.path.slice(prefix.length);
        const slash = rest.indexOf('/');
        if (slash === -1) {
          files.push({ type: 'file', name: rest, ...row });
          continue;
        }
        const name = rest.slice(0, slash);
        const directory = directories.get(name);
        if (directory === undefined) {
          directories.set(name, {
            type: 'directory',
            name,
            path: `${prefix}${name}`,
            fileCount: 1,
          });
        } else {
          directory.fileCount += 1;
        }
      }

      // The root always exists, even when nothing was indexed yet; other directories
      // exist only through the files beneath them.
      if (prefix !== '' && directories.size === 0 && files.length === 0) {
        return null;
      }
      return {
        path,
        entries: [...[...directories.values()].sort(byName), ...files.sort(byName)],
      };
    },

    async getFile(repositoryId, fileId) {
      const file = await db.file.findFirst({
        where: { id: fileId, repositoryId },
        select: {
          ...FILE_ENTRY_FIELDS,
          symbols: { orderBy: SOURCE_ORDER },
          chunks: {
            orderBy: [{ startLine: 'asc' }, { id: 'asc' }],
            select: {
              id: true,
              chunkType: true,
              startLine: true,
              endLine: true,
              symbolId: true,
              tokenEstimate: true,
            },
          },
        },
      });
      if (file === null) {
        return null;
      }
      const { symbols, chunks, ...entry } = file;
      return {
        ...entry,
        name: entry.path.slice(entry.path.lastIndexOf('/') + 1),
        symbols: symbols.map(toSymbolSummary),
        chunks,
      };
    },

    async getFileContent(repositoryId, fileId) {
      const file = await db.file.findFirst({
        where: { id: fileId, repositoryId },
        select: { id: true, path: true, language: true, lineCount: true, parseStatus: true },
      });
      if (file === null) {
        return null;
      }
      if (!hasIndexedContent(file.parseStatus)) {
        throw unsupported(
          file.parseStatus === 'skipped'
            ? 'This file is listed but its content is not indexed.'
            : 'The content of this file has not been indexed.',
        );
      }

      const chunks = await db.codeChunk.findMany({
        where: { fileId: file.id, repositoryId },
        orderBy: [{ startLine: 'asc' }, { id: 'asc' }],
        select: { startLine: true, content: true },
      });
      // Chunks are whole lines. Where two overlap (line windows do), they agree.
      const lines: string[] = [];
      for (const chunk of chunks) {
        const chunkLines = chunk.content.split('\n');
        for (let offset = 0; offset < chunkLines.length; offset += 1) {
          lines[chunk.startLine - 1 + offset] = chunkLines[offset] ?? '';
        }
      }
      for (let index = 0; index < lines.length; index += 1) {
        lines[index] ??= '';
      }
      return {
        fileId: file.id,
        path: file.path,
        language: file.language,
        lineCount: lines.length,
        content: lines.join('\n'),
      };
    },

    async searchSymbols(repositoryId, { q, kind, limit }) {
      const lowered = q.toLowerCase();
      const matches: SymbolMatch[] = [];
      const seen = new Set<string>();

      // Three passes, best matches first, each answered by an index on the name.
      const passes: { where: Prisma.StringFilter<'CodeSymbol'>; accepts(name: string): boolean }[] =
        [
          { where: { equals: q, mode: 'insensitive' }, accepts: (name) => name === lowered },
          {
            where: { startsWith: literal(q), mode: 'insensitive' },
            accepts: (name) => name.startsWith(lowered),
          },
          {
            where: { contains: literal(q), mode: 'insensitive' },
            accepts: (name) => name.includes(lowered),
          },
        ];

      for (const pass of passes) {
        if (matches.length >= limit) {
          break;
        }
        const rows = await db.codeSymbol.findMany({
          where: {
            repositoryId,
            name: pass.where,
            ...(kind === undefined ? {} : { kind }),
            ...(seen.size === 0 ? {} : { id: { notIn: [...seen] } }),
          },
          orderBy: [{ name: 'asc' }, { qualifiedName: 'asc' }, { id: 'asc' }],
          take: limit - matches.length,
          include: { file: { select: SYMBOL_FILE_FIELDS } },
        });
        // The database's collation decided which rows came back; the order shown is ours.
        rows.sort(
          (a, b) =>
            byName(a, b) ||
            (a.qualifiedName < b.qualifiedName ? -1 : a.qualifiedName > b.qualifiedName ? 1 : 0),
        );
        for (const row of rows) {
          // Belt and braces: the patterns above are already taken literally.
          if (!pass.accepts(row.name.toLowerCase())) {
            continue;
          }
          seen.add(row.id);
          matches.push({ ...toSymbolSummary(row), file: row.file });
        }
      }
      return matches;
    },

    async getSymbol(repositoryId, symbolId) {
      const symbol = await db.codeSymbol.findFirst({
        where: { id: symbolId, repositoryId },
        include: {
          file: { select: SYMBOL_FILE_FIELDS },
          parent: true,
          children: { orderBy: SOURCE_ORDER },
        },
      });
      if (symbol === null) {
        return null;
      }

      const usedBy = { repositoryId, targetSymbolId: symbol.id };
      const uses = { repositoryId, sourceSymbolId: symbol.id };
      const [callerRows, callerCount, calleeRows, calleeCount] = await Promise.all([
        db.symbolReference.findMany({
          where: usedBy,
          orderBy: [{ sourceFile: { path: 'asc' } }, { line: 'asc' }, { id: 'asc' }],
          take: SYMBOL_REFERENCE_LIMIT,
          include: { sourceSymbol: true, sourceFile: { select: SYMBOL_FILE_FIELDS } },
        }),
        db.symbolReference.count({ where: usedBy }),
        db.symbolReference.findMany({
          where: uses,
          orderBy: [{ line: 'asc' }, { id: 'asc' }],
          take: SYMBOL_REFERENCE_LIMIT,
          include: { targetSymbol: { include: { file: { select: SYMBOL_FILE_FIELDS } } } },
        }),
        db.symbolReference.count({ where: uses }),
      ]);
      const callers: SymbolReference[] = callerRows.map((row) => ({
        kind: row.kind,
        resolution: row.resolution,
        name: row.targetName,
        line: row.line,
        symbol: row.sourceSymbol === null ? null : toSymbolSummary(row.sourceSymbol),
        file: row.sourceFile,
      }));
      const callees: SymbolReference[] = calleeRows.map((row) => ({
        kind: row.kind,
        resolution: row.resolution,
        name: row.targetName,
        line: row.line,
        symbol: row.targetSymbol === null ? null : toSymbolSummary(row.targetSymbol),
        file: row.targetSymbol?.file ?? null,
      }));

      return {
        ...toSymbolSummary(symbol),
        docstring: symbol.docstring,
        file: symbol.file,
        parent: symbol.parent === null ? null : toSymbolSummary(symbol.parent),
        children: symbol.children.map(toSymbolSummary),
        callers,
        callerCount,
        callees,
        calleeCount,
      };
    },
  };
}
