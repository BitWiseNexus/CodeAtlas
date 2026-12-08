import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IndexRunErrorCode } from '@codeatlas/shared';
import type { ParseStatus, Prisma } from '../../generated/prisma/client.js';
import { allowsAiProcessing } from '../../ai/consent.js';
import type { IndexJob } from '../../jobs/queues.js';
import type { Db } from '../../lib/db.js';
import { AppError } from '../../lib/errors.js';
import { uuidv7 } from '../../lib/ids.js';
import type { Logger } from '../../lib/logger.js';
import {
  InstallationNotFoundError,
  SourceNotAccessibleError,
  type GithubModule,
} from '../github/index.js';
import {
  ArchiveDownloadError,
  ArchiveRejectedError,
  extractArchive,
  type ArchiveLimits,
  type SnapshotFile,
} from './archive.js';
import type { ImportDraft } from '../graph/bindings.js';
import type { ReferenceDraft } from '../graph/extract.js';
import {
  createReferenceResolver,
  type ModelFile,
  type ModelSymbol,
  type ResolvedReference,
} from '../graph/references.js';
import { createImportResolver, isScriptConfig, type ImportTarget } from '../graph/resolve.js';
import { countPending, createVectorCarry, discardOtherModels } from '../embeddings/store.js';
import { CHUNKER_VERSION, parseFile, type ParsedFile } from '../parsing/index.js';
import { detectLanguage, inspectContent } from './filter.js';
import {
  fetchPlanned,
  MAX_CONFIG_BYTES,
  planIncremental,
  type FallbackReason,
} from './incremental.js';
import { completeRun, failRun, RUN_ERROR_MESSAGES } from './runs.js';

/** Every snapshot is unpacked into its own directory with this prefix under the temp root. */
export const TEMP_DIRECTORY_PREFIX = 'codeatlas-index-';

/** How often, at most, progress is written to the run while files stream past. */
const PROGRESS_INTERVAL_MS = 500;
/** Rows per statement when writing files, symbols and chunks. */
const BATCH_SIZE = 500;
/** Chunk text per statement, at most: chunks can be long, and 500 long ones are too much at once. */
const WRITE_BATCH_CHARACTERS = 4_000_000;
/** Used when the caller sets no limit of its own (tests). */
const DEFAULT_MAX_CHUNKS = 200_000;
/** Files whose stored references are checked per query in the graph stage. */
const REFERENCE_CHECK_FILES = 200;

/**
 * The attempt failed for a reason that may pass (GitHub unreachable, for example). The
 * run is left active so the queue can try again.
 */
export class RetryableRunError extends Error {
  constructor(readonly code: IndexRunErrorCode) {
    super(`Index run attempt failed: ${code}`);
    this.name = 'RetryableRunError';
  }
}

/** The run stopped being active under us: its repository was disconnected, or it was ended elsewhere. */
class RunGoneError extends Error {}

/** A reason to end the run that retrying cannot change. */
class RunFailure extends Error {
  constructor(readonly code: IndexRunErrorCode) {
    super(RUN_ERROR_MESSAGES[code]);
  }
}

interface FileState {
  path: string;
  language: string | null;
  sizeBytes: number;
  lineCount: number;
  blobSha: string;
  parseStatus: ParseStatus;
  skipReason: string | null;
}

/** A file of the snapshot with where its content lies while the run lasts. */
interface SnapshotState extends FileState {
  localPath: string | null;
}

/** What is known of a file from the previous index. */
interface PreviousFile {
  id: string;
  blobSha: string;
  parseStatus: ParseStatus;
  skipReason: string | null;
  lineCount: number;
}

/** What the parsing stage keeps of a file's symbols and chunks. */
type StoredParse = Omit<ParsedFile, 'imports' | 'references'>;

/** What the parsing stage keeps of a file for the graph stage: nothing with source text in it. */
interface StoredFacts {
  symbols: Pick<ParsedFile['symbols'][number], 'name' | 'kind' | 'isExported' | 'parent'>[];
  imports: ImportDraft[];
  references: ReferenceDraft[];
}

/** A parsed file's imports and uses of names, with where each leads. */
interface StoredEdges {
  dependencies: (ImportDraft & ImportTarget)[];
  references: (ReferenceDraft & ResolvedReference)[];
}

/**
 * What the graph stage worked out for the write that follows: the IDs the symbols of
 * newly parsed files will have (so that edges can already point at them), and what has to
 * change in the edges of files that were not parsed again.
 */
interface GraphPlan {
  symbolIds: Map<string, string[]>;
  dependencyUpdates: ({ id: string } & ImportTarget)[];
  referenceUpdates: ({ id: string } & ResolvedReference)[];
}

/**
 * Whether a file's symbols and chunks have to be built: it is new, its content changed,
 * it was never parsed (or not successfully), or the chunking rules changed since.
 */
function needsParsing(
  state: FileState,
  previous: Pick<PreviousFile, 'blobSha' | 'parseStatus'> | undefined,
  rechunkAll: boolean,
): boolean {
  if (state.parseStatus === 'skipped') {
    return false;
  }
  if (previous === undefined || rechunkAll) {
    return true;
  }
  return (
    previous.blobSha !== state.blobSha ||
    (previous.parseStatus !== 'parsed' && previous.parseStatus !== 'fallback')
  );
}

/** Where the parsed form of a snapshot file is kept between the parsing stage and the write. */
function parsedPath(localPath: string): string {
  return `${localPath}.parsed`;
}

/** Where a file's imports and uses of names are kept, as written, for the graph stage. */
function factsPath(localPath: string): string {
  return `${localPath}.facts`;
}

/** Where the graph stage leaves a file's resolved edges for the write. */
function edgesPath(localPath: string): string {
  return `${localPath}.edges`;
}

/** Reads back what this run wrote a moment ago, in a directory only this run uses. */
async function readSpill<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T | null;
  } catch {
    return null;
  }
}

function sameTarget(a: ImportTarget, b: ImportTarget): boolean {
  return (
    a.targetPath === b.targetPath &&
    a.isExternal === b.isExternal &&
    a.externalPackage === b.externalPackage
  );
}

/** Collects items that share a key, so that each group can be written with one statement. */
function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [item]);
    } else {
      group.push(item);
    }
  }
  return [...groups.values()];
}

interface IndexTotals {
  changed: number;
  indexable: number;
  /** Files whose symbols and chunks were rebuilt in this run. */
  parsedFiles: number;
  /** Of those, files a parser exists for and failed on, and files nothing could be made of. */
  parserFailures: number;
  parseErrors: number;
  redactions: number;
  symbols: number;
  chunks: number;
  /** Imports and uses of names stored for the repository after this run. */
  dependencies: number;
  references: number;
  /** Chunks left for the embedding stage. Zero ends the run when the index is stored. */
  toEmbed: number;
}

/** What the orchestrator needs to hand a stored index on to be embedded. */
export interface EmbeddingHandOff {
  /** The model vectors are made with; vectors of another model are discarded. */
  model: string;
  dimensions: number;
  /** Hands the run to the embedding job. Rejects if the queue does not take it. */
  enqueue(job: IndexJob): Promise<void>;
}

export interface IndexOrchestratorDependencies {
  db: Db;
  logger: Logger;
  github: Pick<GithubModule, 'getRepositorySource'>;
  limits: ArchiveLimits;
  /** Most chunks a repository may have; more fails the run with `REPO_TOO_LARGE`. */
  maxChunks?: number;
  /** Where snapshots are unpacked. Defaults to the operating system's temp directory. */
  tempRoot?: string;
  /** Absent when no AI service is configured: then runs end once the index is stored. */
  embedding?: EmbeddingHandOff;
}

export interface IndexOrchestrator {
  /**
   * Performs an index run: downloads the tracked branch's snapshot, decides which files
   * to index, parses the ones that changed, works out where imports and uses of names
   * lead, and records files, symbols, chunks and edges. Safe to call again for the same
   * run; a run that is no longer active is left alone.
   *
   * Ends the run itself, as completed or failed, unless chunks are left to embed: then
   * the run stays active in the `embedding` stage and is handed to the embedding job. The one exception is a failure that may
   * be temporary while more attempts remain (`finalAttempt` false): then it throws
   * `RetryableRunError` and leaves the run active.
   */
  run(runId: string, options: { finalAttempt: boolean }): Promise<void>;
}

function classify(error: unknown): { code: IndexRunErrorCode; retryable: boolean; known: boolean } {
  if (error instanceof RunFailure) {
    return { code: error.code, retryable: false, known: true };
  }
  if (error instanceof ArchiveRejectedError) {
    return { code: error.code, retryable: false, known: true };
  }
  if (error instanceof SourceNotAccessibleError || error instanceof InstallationNotFoundError) {
    return { code: 'REPOSITORY_NOT_ACCESSIBLE', retryable: false, known: true };
  }
  if (error instanceof AppError && error.code === 'GITHUB_REAUTH_REQUIRED') {
    return { code: 'REPOSITORY_NOT_ACCESSIBLE', retryable: false, known: true };
  }
  if (error instanceof ArchiveDownloadError) {
    return { code: 'GITHUB_UNAVAILABLE', retryable: true, known: true };
  }
  if (
    error instanceof AppError &&
    (error.code === 'GITHUB_UNAVAILABLE' || error.code === 'SERVICE_UNAVAILABLE')
  ) {
    return { code: 'GITHUB_UNAVAILABLE', retryable: true, known: true };
  }
  return { code: 'INTERNAL_ERROR', retryable: true, known: false };
}

function batches<T>(items: readonly T[]): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < items.length; start += BATCH_SIZE) {
    result.push(items.slice(start, start + BATCH_SIZE));
  }
  return result;
}

export function createIndexOrchestrator(deps: IndexOrchestratorDependencies): IndexOrchestrator {
  const { db, logger, github, limits, embedding } = deps;
  const tempRoot = deps.tempRoot ?? os.tmpdir();
  const maxChunks = deps.maxChunks ?? DEFAULT_MAX_CHUNKS;

  /** Writes to the run only while it is still running; otherwise the work is abandoned. */
  async function updateRun(runId: string, data: Prisma.IndexRunUpdateManyMutationInput) {
    const result = await db.indexRun.updateMany({ where: { id: runId, status: 'running' }, data });
    if (result.count === 0) {
      throw new RunGoneError();
    }
  }

  /**
   * Reports how many files have been handled, at most every `PROGRESS_INTERVAL_MS` and
   * never with two writes in flight. Progress is best effort: a failed write is ignored.
   */
  function createProgressReporter(runId: string) {
    let lastWrite = 0;
    let inFlight: Promise<void> = Promise.resolve();
    let busy = false;
    return {
      report(filesProcessed: number): void {
        const now = Date.now();
        if (busy || now - lastWrite < PROGRESS_INTERVAL_MS) {
          return;
        }
        busy = true;
        lastWrite = now;
        inFlight = db.indexRun
          .updateMany({ where: { id: runId, status: 'running' }, data: { filesProcessed } })
          .then(
            () => undefined,
            () => undefined,
          )
          .finally(() => {
            busy = false;
          });
      },
      /** Waits for a write in flight, so a later definitive write is not overtaken. */
      settle: () => inFlight,
    };
  }

  /** Applies the content rules to the files that were kept and builds their final records. */
  async function filterSnapshot(
    snapshot: readonly SnapshotFile[],
    onProgress: (done: number) => void,
  ): Promise<SnapshotState[]> {
    const states: SnapshotState[] = [];
    for (const file of snapshot) {
      let skipReason: string | null = file.skipReason;
      let lineCount = 0;
      if (file.carried !== undefined) {
        // The same content as in the previous index, which judged it already.
        skipReason = file.carried.skipReason;
        lineCount = file.carried.lineCount;
      } else if (file.localPath !== null) {
        const verdict = inspectContent(await readFile(file.localPath));
        skipReason = verdict.skipReason;
        lineCount = verdict.lineCount;
      }
      states.push({
        path: file.path,
        language: detectLanguage(file.path),
        sizeBytes: file.sizeBytes,
        lineCount,
        blobSha: file.blobSha,
        // Accepted files are `pending` until the parsing stage has dealt with them.
        parseStatus: skipReason === null ? 'pending' : 'skipped',
        skipReason,
        localPath: skipReason === null ? file.localPath : null,
      });
      onProgress(states.length);
    }
    return states;
  }

  /** Parses one file. A failure here is a bug in the parsing code; it costs that file, not the run. */
  async function parseQuietly(state: SnapshotState): Promise<ParsedFile | null> {
    if (state.localPath === null) {
      return null;
    }
    try {
      return await parseFile(state.path, await readFile(state.localPath));
    } catch {
      return null;
    }
  }

  /**
   * Parses every file that needs it and leaves the result next to the file, replacing it,
   * so that the write that follows is short and holds no more than one file in memory.
   * Nothing is written to the database here.
   */
  async function parseSnapshot(
    previous: ReadonlyMap<string, PreviousFile>,
    rechunkAll: boolean,
    states: readonly SnapshotState[],
    onProgress: (done: number) => void,
  ): Promise<void> {
    let done = 0;
    let chunks = 0;
    for (const state of states) {
      if (state.localPath !== null && needsParsing(state, previous.get(state.path), rechunkAll)) {
        const parsed = await parseQuietly(state);
        chunks += parsed?.chunks.length ?? 0;
        if (chunks > maxChunks) {
          throw new RunFailure('REPO_TOO_LARGE');
        }
        if (parsed === null) {
          await writeFile(parsedPath(state.localPath), 'null');
        } else {
          const { imports, references, ...stored } = parsed;
          await writeFile(
            parsedPath(state.localPath),
            JSON.stringify(stored satisfies StoredParse),
          );
          if (parsed.parseStatus === 'parsed') {
            const facts: StoredFacts = {
              symbols: parsed.symbols.map(({ name, kind, isExported, parent }) => ({
                name,
                kind,
                isExported,
                parent,
              })),
              imports,
              references,
            };
            await writeFile(factsPath(state.localPath), JSON.stringify(facts));
          }
        }
        await rm(state.localPath, { force: true });
      }
      done += 1;
      onProgress(done);
    }
  }

  /** The text of the project config files, read before the parsing stage removes any of them. */
  async function readConfigs(states: readonly SnapshotState[]): Promise<Map<string, string>> {
    const configs = new Map<string, string>();
    for (const state of states) {
      if (
        state.localPath !== null &&
        state.sizeBytes <= MAX_CONFIG_BYTES &&
        isScriptConfig(state.path)
      ) {
        configs.set(state.path, await readFile(state.localPath, 'utf8'));
      }
    }
    return configs;
  }

  /**
   * Works out where every import and every use of a name in the repository leads, for the
   * snapshot as a whole. Where an import leads depends on which files exist, and what a
   * name stands for on the symbols of other files, so a change to one file can move the
   * edges of files that did not change: all of them are looked at again, and only the
   * differences are kept for the write. Nothing is written to the database here.
   */
  async function buildGraph(
    repositoryId: string,
    previous: ReadonlyMap<string, PreviousFile>,
    rechunkAll: boolean,
    states: readonly SnapshotState[],
    configs: ReadonlyMap<string, string>,
    onProgress: (done: number) => void,
  ): Promise<GraphPlan> {
    const plan: GraphPlan = { symbolIds: new Map(), dependencyUpdates: [], referenceUpdates: [] };

    const targets: (SnapshotState & { localPath: string })[] = [];
    /** Files that keep what was stored for them, by the ID of their row. */
    const kept = new Map<string, string>();
    let sameFiles = states.length === previous.size;
    for (const state of states) {
      const before = previous.get(state.path);
      if (
        before === undefined ||
        (before.parseStatus === 'skipped') !== (state.parseStatus === 'skipped')
      ) {
        sameFiles = false;
      }
      if (state.localPath !== null && needsParsing(state, before, rechunkAll)) {
        targets.push({ ...state, localPath: state.localPath });
      } else if (before?.parseStatus === 'parsed' && state.parseStatus !== 'skipped') {
        kept.set(before.id, state.path);
      }
    }
    // The same files with the same content lead to the same edges.
    if (targets.length === 0 && sameFiles) {
      return plan;
    }

    const resolveImport = createImportResolver({
      paths: new Set(states.map((state) => state.path)),
      configs,
    });
    const files: ModelFile[] = [];
    const pathById = new Map([...previous].map(([path, row]) => [row.id, path]));

    // Files that were not parsed again: their symbols and imports are in the database.
    const keptSymbols = new Map<string, ModelSymbol[]>();
    const keptImports = new Map<string, ModelFile['imports']>();
    if (kept.size > 0) {
      const symbolRows = await db.codeSymbol.findMany({
        where: { repositoryId },
        select: {
          id: true,
          fileId: true,
          name: true,
          kind: true,
          isExported: true,
          parentSymbolId: true,
        },
      });
      for (const row of symbolRows) {
        if (kept.has(row.fileId)) {
          const list = keptSymbols.get(row.fileId) ?? [];
          list.push({
            id: row.id,
            name: row.name,
            kind: row.kind,
            isExported: row.isExported,
            parentId: row.parentSymbolId,
          });
          keptSymbols.set(row.fileId, list);
        }
      }
      const dependencyRows = await db.fileDependency.findMany({
        where: { repositoryId },
        select: {
          id: true,
          sourceFileId: true,
          targetFileId: true,
          specifier: true,
          kind: true,
          importedNames: true,
          isExternal: true,
          externalPackage: true,
        },
      });
      for (const row of dependencyRows) {
        const path = kept.get(row.sourceFileId);
        if (path === undefined) {
          continue;
        }
        const target = resolveImport(path, row);
        const stored: ImportTarget = {
          targetPath: row.targetFileId === null ? null : (pathById.get(row.targetFileId) ?? null),
          isExternal: row.isExternal,
          externalPackage: row.externalPackage,
        };
        if (!sameTarget(target, stored)) {
          plan.dependencyUpdates.push({ id: row.id, ...target });
        }
        const list = keptImports.get(row.sourceFileId) ?? [];
        list.push({
          specifier: row.specifier,
          kind: row.kind,
          importedNames: row.importedNames,
          targetPath: target.targetPath,
        });
        keptImports.set(row.sourceFileId, list);
      }
    }
    for (const [fileId, path] of kept) {
      files.push({
        path,
        symbols: keptSymbols.get(fileId) ?? [],
        imports: keptImports.get(fileId) ?? [],
      });
    }

    // Files parsed in this run: their symbols get their IDs now, so that edges can point
    // at them before they are stored.
    const resolvedImports = new Map<string, StoredEdges['dependencies']>();
    for (const state of targets) {
      const facts = await readSpill<StoredFacts>(factsPath(state.localPath));
      if (facts === null) {
        continue;
      }
      const ids = facts.symbols.map(() => uuidv7());
      plan.symbolIds.set(state.path, ids);
      const dependencies = facts.imports.map((draft) => ({
        ...draft,
        ...resolveImport(state.path, draft),
      }));
      resolvedImports.set(state.path, dependencies);
      files.push({
        path: state.path,
        symbols: facts.symbols.map((symbol, position) => ({
          id: ids[position] ?? '',
          name: symbol.name,
          kind: symbol.kind,
          isExported: symbol.isExported,
          parentId: symbol.parent === null ? null : (ids[symbol.parent] ?? null),
        })),
        imports: dependencies,
      });
    }

    const resolver = createReferenceResolver(files);
    let done = 0;
    for (const state of targets) {
      const dependencies = resolvedImports.get(state.path);
      const ids = plan.symbolIds.get(state.path);
      const facts =
        dependencies === undefined
          ? null
          : await readSpill<StoredFacts>(factsPath(state.localPath));
      if (facts !== null && dependencies !== undefined && ids !== undefined) {
        const edges: StoredEdges = {
          dependencies,
          references: facts.references.map((reference) => ({
            ...reference,
            ...resolver.resolve(state.path, {
              sourceSymbolId: reference.symbol === null ? null : (ids[reference.symbol] ?? null),
              name: reference.name,
              kind: reference.kind,
            }),
          })),
        };
        await writeFile(edgesPath(state.localPath), JSON.stringify(edges));
      }
      done += 1;
      onProgress(done);
    }

    // The uses of names stored for the other files, a few files at a time.
    const keptIds = [...kept.keys()];
    for (let start = 0; start < keptIds.length; start += REFERENCE_CHECK_FILES) {
      const batch = keptIds.slice(start, start + REFERENCE_CHECK_FILES);
      const rows = await db.symbolReference.findMany({
        where: { sourceFileId: { in: batch } },
        select: {
          id: true,
          sourceFileId: true,
          sourceSymbolId: true,
          targetSymbolId: true,
          targetName: true,
          kind: true,
          resolution: true,
        },
      });
      for (const row of rows) {
        const path = kept.get(row.sourceFileId);
        if (path === undefined) {
          continue;
        }
        const resolved = resolver.resolve(path, {
          sourceSymbolId: row.sourceSymbolId,
          name: row.targetName,
          kind: row.kind,
        });
        if (
          resolved.targetSymbolId !== row.targetSymbolId ||
          resolved.resolution !== row.resolution
        ) {
          plan.referenceUpdates.push({ id: row.id, ...resolved });
        }
      }
      done += batch.length;
      onProgress(done);
    }
    return plan;
  }

  /** The parsed form of a file: from the parsing stage, or made now if that stage skipped it. */
  async function loadParsed(state: SnapshotState): Promise<StoredParse | null> {
    if (state.localPath === null) {
      return null;
    }
    let stored: string;
    try {
      stored = await readFile(parsedPath(state.localPath), 'utf8');
    } catch {
      // The file's record changed between the parsing stage and this write.
      return parseQuietly(state);
    }
    // Written by this run a moment ago, in a directory only this run uses.
    return JSON.parse(stored) as StoredParse | null;
  }

  /**
   * Makes the index match the snapshot and ends the run (or moves it on to the embedding
   * stage), in one transaction, so a reader
   * never sees half of an index: `files` rows are added, updated and removed (unchanged
   * files keep their IDs), the symbols, chunks and edges of every file that needed parsing
   * are replaced, and the edges of the other files are brought up to date.
   */
  async function persist(
    runId: string,
    repositoryId: string,
    headCommitSha: string,
    rechunkAll: boolean,
    states: readonly SnapshotState[],
    plan: GraphPlan,
  ): Promise<IndexTotals> {
    return db.$transaction(
      async (tx) => {
        const existing = new Map(
          (
            await tx.file.findMany({
              where: { repositoryId },
              select: {
                id: true,
                path: true,
                language: true,
                blobSha: true,
                parseStatus: true,
                skipReason: true,
              },
            })
          ).map((row) => [row.path, row]),
        );
        /** The row of every file of the snapshot, once it exists. */
        const idByPath = new Map([...existing].map(([path, row]) => [path, row.id]));

        /** What is stored of a file: everything but where its content lies during the run. */
        const record = (state: SnapshotState): FileState => ({
          path: state.path,
          language: state.language,
          sizeBytes: state.sizeBytes,
          lineCount: state.lineCount,
          blobSha: state.blobSha,
          parseStatus: state.parseStatus,
          skipReason: state.skipReason,
        });
        const created: SnapshotState[] = [];
        const updated: { id: string; state: SnapshotState }[] = [];
        const unchangedIds: string[] = [];
        /** Files whose symbols and chunks are rebuilt, with the ID of their row once known. */
        const targets: { id: string; state: SnapshotState }[] = [];
        /** Rows that may have symbols and chunks from before which no longer apply. */
        const staleIds: string[] = [];

        for (const state of states) {
          const row = existing.get(state.path);
          if (row === undefined) {
            created.push(state);
            continue;
          }
          existing.delete(state.path);
          const skippedBefore = row.parseStatus === 'skipped';
          const skippedNow = state.parseStatus === 'skipped';
          const reparse = needsParsing(state, row, rechunkAll);
          if (
            row.blobSha !== state.blobSha ||
            skippedBefore !== skippedNow ||
            row.skipReason !== state.skipReason ||
            row.language !== state.language
          ) {
            updated.push({ id: row.id, state });
          } else {
            unchangedIds.push(row.id);
          }
          if (reparse) {
            targets.push({ id: row.id, state });
          }
          if (reparse || (skippedNow && !skippedBefore)) {
            staleIds.push(row.id);
          }
        }
        // Whatever is left was in the previous index and is not in this snapshot.
        const removedIds = [...existing.values()].map((row) => row.id);
        // Chunks whose text survives the rewrite of their file keep their vector.
        const carry = createVectorCarry(tx, repositoryId);

        for (const batch of batches(removedIds)) {
          // Their symbols and chunks go with them.
          await tx.file.deleteMany({ where: { id: { in: batch } } });
        }
        for (const batch of batches(staleIds)) {
          await tx.symbolReference.deleteMany({ where: { sourceFileId: { in: batch } } });
          await tx.fileDependency.deleteMany({ where: { sourceFileId: { in: batch } } });
          await carry.keep(batch);
          await tx.codeChunk.deleteMany({ where: { fileId: { in: batch } } });
          await tx.codeSymbol.deleteMany({ where: { fileId: { in: batch } } });
        }
        for (const batch of batches(created)) {
          const rows = await tx.file.createManyAndReturn({
            data: batch.map((state) => ({
              ...record(state),
              repositoryId,
              lastIndexRunId: runId,
            })),
            select: { id: true, path: true },
          });
          const ids = new Map(rows.map((row) => [row.path, row.id]));
          for (const row of rows) {
            idByPath.set(row.path, row.id);
          }
          for (const state of batch) {
            const id = ids.get(state.path);
            if (id !== undefined && state.parseStatus !== 'skipped') {
              targets.push({ id, state });
            }
          }
        }
        for (const { id, state } of updated) {
          await tx.file.update({
            where: { id },
            data: { ...record(state), lastIndexRunId: runId },
          });
        }
        for (const batch of batches(unchangedIds)) {
          await tx.file.updateMany({
            where: { id: { in: batch } },
            data: { lastIndexRunId: runId },
          });
        }

        // Symbols and chunks, written a batch at a time. A symbol's ID is made here because
        // its children and its chunks refer to it within the same batch.
        let symbolRows: Prisma.CodeSymbolCreateManyInput[] = [];
        let chunkRows: Prisma.CodeChunkCreateManyInput[] = [];
        let pendingCharacters = 0;
        let outcomes = new Map<ParseStatus, string[]>();
        const flush = async () => {
          if (symbolRows.length > 0) {
            await tx.codeSymbol.createMany({ data: symbolRows });
          }
          if (chunkRows.length > 0) {
            await tx.codeChunk.createMany({ data: chunkRows });
          }
          for (const [parseStatus, ids] of outcomes) {
            await tx.file.updateMany({ where: { id: { in: ids } }, data: { parseStatus } });
          }
          symbolRows = [];
          chunkRows = [];
          pendingCharacters = 0;
          outcomes = new Map();
        };

        let parserFailures = 0;
        let parseErrors = 0;
        let redactions = 0;
        /** Files whose symbols were stored under the IDs the graph stage gave them. */
        const linked: { fileId: string; state: SnapshotState; symbolIds: string[] }[] = [];
        /** IDs the graph stage handed out for symbols that were not stored after all. */
        const dropped = new Set<string>();
        for (const { id: fileId, state } of targets) {
          const parsed = await loadParsed(state);
          const status: ParseStatus = parsed === null ? 'error' : parsed.parseStatus;
          outcomes.set(status, [...(outcomes.get(status) ?? []), fileId]);
          const planned = plan.symbolIds.get(state.path);
          if (parsed === null) {
            parseErrors += 1;
            planned?.forEach((id) => dropped.add(id));
            continue;
          }
          parserFailures += parsed.parserFailed ? 1 : 0;
          redactions += parsed.redactions;

          let symbolIds: string[];
          if (planned?.length === parsed.symbols.length) {
            symbolIds = planned;
            linked.push({ fileId, state, symbolIds });
          } else {
            symbolIds = parsed.symbols.map(() => uuidv7());
            planned?.forEach((id) => dropped.add(id));
          }
          parsed.symbols.forEach((symbol, position) => {
            symbolRows.push({
              id: symbolIds[position],
              repositoryId,
              fileId,
              parentSymbolId: symbol.parent === null ? null : (symbolIds[symbol.parent] ?? null),
              name: symbol.name,
              qualifiedName: symbol.qualifiedName,
              kind: symbol.kind,
              signature: symbol.signature,
              docstring: symbol.docstring,
              startLine: symbol.startLine,
              endLine: symbol.endLine,
              isExported: symbol.isExported,
            });
          });
          for (const chunk of parsed.chunks) {
            chunkRows.push({
              repositoryId,
              fileId,
              symbolId: chunk.symbol === null ? null : (symbolIds[chunk.symbol] ?? null),
              chunkType: chunk.chunkType,
              content: chunk.content,
              contextHeader: chunk.contextHeader,
              startLine: chunk.startLine,
              endLine: chunk.endLine,
              tokenEstimate: chunk.tokenEstimate,
              contentHash: chunk.contentHash,
            });
            pendingCharacters += chunk.content.length;
          }
          if (
            symbolRows.length + chunkRows.length >= BATCH_SIZE ||
            pendingCharacters >= WRITE_BATCH_CHARACTERS
          ) {
            await flush();
          }
        }
        await flush();
        await carry.restore();

        // Edges, now that every file and every symbol they can point at is stored.
        const known = (resolved: ResolvedReference): ResolvedReference =>
          resolved.targetSymbolId !== null && dropped.has(resolved.targetSymbolId)
            ? { targetSymbolId: null, resolution: 'unresolved' }
            : { targetSymbolId: resolved.targetSymbolId, resolution: resolved.resolution };
        const targetFileId = (target: ImportTarget): string | null =>
          target.targetPath === null ? null : (idByPath.get(target.targetPath) ?? null);

        let dependencyRows: Prisma.FileDependencyCreateManyInput[] = [];
        let referenceRows: Prisma.SymbolReferenceCreateManyInput[] = [];
        const flushEdges = async () => {
          if (dependencyRows.length > 0) {
            await tx.fileDependency.createMany({ data: dependencyRows });
          }
          if (referenceRows.length > 0) {
            await tx.symbolReference.createMany({ data: referenceRows });
          }
          dependencyRows = [];
          referenceRows = [];
        };
        for (const { fileId, state, symbolIds } of linked) {
          const edges =
            state.localPath === null
              ? null
              : await readSpill<StoredEdges>(edgesPath(state.localPath));
          if (edges === null) {
            continue;
          }
          for (const dependency of edges.dependencies) {
            dependencyRows.push({
              repositoryId,
              sourceFileId: fileId,
              targetFileId: targetFileId(dependency),
              specifier: dependency.specifier,
              kind: dependency.kind,
              isExternal: dependency.isExternal,
              externalPackage: dependency.externalPackage,
              importedNames: dependency.importedNames,
              line: dependency.line,
            });
          }
          for (const reference of edges.references) {
            referenceRows.push({
              repositoryId,
              sourceFileId: fileId,
              sourceSymbolId:
                reference.symbol === null ? null : (symbolIds[reference.symbol] ?? null),
              targetName: reference.name,
              kind: reference.kind,
              line: reference.line,
              ...known(reference),
            });
          }
          if (dependencyRows.length + referenceRows.length >= BATCH_SIZE) {
            await flushEdges();
          }
        }
        await flushEdges();

        // Edges of files that were not parsed again and now lead somewhere else.
        const dependencyGroups = groupBy(
          plan.dependencyUpdates,
          (update) =>
            `${update.targetPath ?? ''}\n${String(update.isExternal)}\n${update.externalPackage ?? ''}`,
        );
        for (const group of dependencyGroups) {
          const target = group[0];
          if (target === undefined) {
            continue;
          }
          for (const batch of batches(group)) {
            await tx.fileDependency.updateMany({
              where: { id: { in: batch.map((update) => update.id) } },
              data: {
                targetFileId: targetFileId(target),
                isExternal: target.isExternal,
                externalPackage: target.externalPackage,
              },
            });
          }
        }
        const referenceGroups = groupBy(
          plan.referenceUpdates.map((update) => ({ id: update.id, ...known(update) })),
          (update) => `${update.targetSymbolId ?? ''}\n${update.resolution}`,
        );
        for (const group of referenceGroups) {
          const target = group[0];
          if (target === undefined) {
            continue;
          }
          for (const batch of batches(group)) {
            await tx.symbolReference.updateMany({
              where: { id: { in: batch.map((update) => update.id) } },
              data: { targetSymbolId: target.targetSymbolId, resolution: target.resolution },
            });
          }
        }

        const symbols = await tx.codeSymbol.count({ where: { repositoryId } });
        const chunks = await tx.codeChunk.count({ where: { repositoryId } });
        if (chunks > maxChunks) {
          // Nothing of this run is kept; the previous index stays as it was.
          throw new RunFailure('REPO_TOO_LARGE');
        }
        const dependencies = await tx.fileDependency.count({ where: { repositoryId } });
        const references = await tx.symbolReference.count({ where: { repositoryId } });

        const changed = created.length + updated.length + removedIds.length;
        const indexable = states.filter((state) => state.parseStatus !== 'skipped').length;
        const now = new Date();

        // Whether the chunks may be embedded is decided on what is stored now, not on what
        // was true when the run started: the owner may have agreed, or withdrawn, since.
        const consent = await tx.repository.findUnique({
          where: { id: repositoryId },
          select: { isPrivate: true, aiProcessingAckAt: true },
        });
        if (consent === null) {
          throw new RunGoneError();
        }
        const embeds = embedding !== undefined && allowsAiProcessing(consent);
        let toEmbed = 0;
        if (embeds) {
          await discardOtherModels(tx, repositoryId, embedding.model);
          toEmbed = await countPending(tx, repositoryId);
        }

        const moved = await tx.indexRun.updateMany({
          where: { id: runId, status: 'running' },
          data: {
            filesTotal: states.length,
            filesProcessed: states.length,
            filesChanged: changed,
            chunksTotal: toEmbed,
            chunksEmbedded: 0,
            waitingUntil: null,
            ...(toEmbed > 0 ? { stage: 'embedding' as const } : {}),
          },
        });
        if (moved.count === 0) {
          throw new RunGoneError();
        }
        await tx.repository.updateMany({
          // A repository whose access was revoked in the meantime stays revoked.
          where: { id: repositoryId, status: { in: ['indexing', 'pending', 'ready', 'failed'] } },
          data: { status: 'ready' },
        });
        await tx.repository.update({
          where: { id: repositoryId },
          data: {
            indexedCommitSha: headCommitSha,
            lastIndexedAt: now,
            fileCount: indexable,
            symbolCount: symbols,
            chunkCount: chunks,
            chunkerVersion: CHUNKER_VERSION,
            ...(embeds
              ? { embeddingModel: embedding.model, embeddingDimensions: embedding.dimensions }
              : {}),
          },
        });
        // With chunks left to embed the run goes on; the embedding job ends it.
        if (toEmbed === 0 && !(await completeRun(tx, runId))) {
          throw new RunGoneError();
        }
        return {
          changed,
          indexable,
          parsedFiles: targets.length,
          parserFailures,
          parseErrors,
          redactions,
          symbols,
          chunks,
          dependencies,
          references,
          toEmbed,
        };
      },
      { maxWait: 10_000, timeout: 15 * 60 * 1000 },
    );
  }

  return {
    async run(runId, { finalAttempt }) {
      const run = await db.indexRun.findUnique({
        where: { id: runId },
        include: { repository: true },
      });
      if (run === null || (run.status !== 'queued' && run.status !== 'running')) {
        logger.info({ runId }, 'index run is no longer active; nothing to do');
        return;
      }
      const { repository } = run;
      const log = logger.child({ runId, repositoryId: repository.id });
      let directory: string | null = null;

      if (run.status === 'running' && run.stage === 'embedding') {
        // The index of this run is stored already; only its embedding job may be missing.
        // Starting over would index the repository a second time under the same run.
        if (embedding !== undefined) {
          await embedding.enqueue({ runId, repositoryId: repository.id }).catch(() => undefined);
        }
        log.info('index run is already being embedded; nothing to index');
        return;
      }

      try {
        // Also the entry point of a retry: everything starts again from a clean state.
        const begun = await db.indexRun.updateMany({
          where: { id: runId, status: { in: ['queued', 'running'] } },
          data: {
            status: 'running',
            stage: 'fetching',
            startedAt: run.startedAt ?? new Date(),
            filesTotal: 0,
            filesProcessed: 0,
            filesChanged: 0,
          },
        });
        if (begun.count === 0) {
          throw new RunGoneError();
        }
        await db.repository.updateMany({
          where: { id: repository.id, status: { in: ['pending', 'ready', 'failed'] } },
          data: { status: 'indexing' },
        });
        log.info('index run started');

        const source = await github.getRepositorySource({
          userId: repository.userId,
          installationId: repository.installationId,
          owner: repository.owner,
          name: repository.name,
        });

        // Everything after this uses the commit, not the branch, so a push while the run
        // is under way cannot produce a mixture of two versions.
        const headCommitSha = await source.getBranchHead(repository.trackedBranch);
        if (headCommitSha === null) {
          throw new RunFailure('BRANCH_NOT_FOUND');
        }
        await updateRun(runId, { headCommitSha });

        directory = await mkdtemp(path.join(tempRoot, TEMP_DIRECTORY_PREFIX));
        const progress = createProgressReporter(runId);

        // A change to the chunking rules means every file is cut anew, changed or not.
        const rechunkAll = repository.chunkerVersion !== CHUNKER_VERSION;
        const previous = new Map<string, PreviousFile>(
          (
            await db.file.findMany({
              where: { repositoryId: repository.id },
              select: {
                id: true,
                path: true,
                blobSha: true,
                parseStatus: true,
                skipReason: true,
                lineCount: true,
              },
            })
          ).map((row) => [row.path, row]),
        );

        let snapshot: SnapshotFile[] | null = null;
        if (run.type === 'incremental') {
          const fallBack = async (reason: FallbackReason): Promise<null> => {
            // The run is recorded as what it does.
            await updateRun(runId, { type: 'full', baseCommitSha: null });
            log.info({ reason }, 'incremental run downloads the whole snapshot instead');
            return null;
          };
          snapshot = await (async (): Promise<SnapshotFile[] | null> => {
            if (repository.indexedCommitSha === null || previous.size === 0) {
              return fallBack('no_index');
            }
            if (rechunkAll) {
              return fallBack('chunker_version');
            }
            await updateRun(runId, { baseCommitSha: repository.indexedCommitSha });
            const plan = planIncremental(await source.getTree(headCommitSha), previous, limits);
            if (plan.kind === 'fallback') {
              return fallBack(plan.reason);
            }
            const files = await fetchPlanned(source, plan, directory, (fetched) => {
              progress.report(fetched);
            });
            await progress.settle();
            if (files === null) {
              return fallBack('export_attributes');
            }
            // Numbers only, like every other line about a run.
            log.info({ ...plan.changes, fetched: plan.fetches }, 'read the files that changed');
            return files;
          })();
        }

        if (snapshot === null) {
          const archive = await source.openArchive(headCommitSha);
          snapshot = await extractArchive(Readable.fromWeb(archive), directory, limits, (seen) => {
            progress.report(seen);
          });
          await progress.settle();
        }

        await updateRun(runId, {
          stage: 'filtering',
          filesTotal: snapshot.length,
          filesProcessed: 0,
        });
        const states = await filterSnapshot(snapshot, (done) => {
          progress.report(done);
        });
        await progress.settle();

        const configs = await readConfigs(states);
        await updateRun(runId, { stage: 'parsing', filesProcessed: 0 });
        await parseSnapshot(previous, rechunkAll, states, (done) => {
          progress.report(done);
        });
        await progress.settle();

        await updateRun(runId, { stage: 'graph', filesProcessed: 0 });
        const plan = await buildGraph(
          repository.id,
          previous,
          rechunkAll,
          states,
          configs,
          (done) => {
            progress.report(done);
          },
        );
        await progress.settle();

        await updateRun(runId, { stage: 'finalizing', filesProcessed: states.length });
        const totals = await persist(runId, repository.id, headCommitSha, rechunkAll, states, plan);

        // Numbers only: what the files are called and what they contain stays out of the log.
        if (totals.toEmbed === 0 || embedding === undefined) {
          log.info({ files: states.length, headCommitSha, ...totals }, 'index run completed');
          return;
        }
        log.info({ files: states.length, headCommitSha, ...totals }, 'index stored; embedding');
        try {
          await embedding.enqueue({ runId, repositoryId: repository.id });
        } catch {
          // The index is in place; only its embeddings are missing. The next run adds them.
          await failRun(db, runId, 'QUEUE_UNAVAILABLE');
          log.warn({ errorCode: 'QUEUE_UNAVAILABLE' }, 'could not hand the run on to be embedded');
        }
      } catch (error) {
        if (error instanceof RunGoneError) {
          log.info('index run was ended or its repository disconnected; abandoning it');
          return;
        }

        const { code, retryable, known } = classify(error);
        if (!known) {
          // An unexpected error is a bug: keep the details for whoever reads the log.
          log.error({ err: error }, 'index run attempt failed unexpectedly');
        }
        if (retryable && !finalAttempt) {
          log.warn({ errorCode: code }, 'index run attempt failed; it will be retried');
          throw new RetryableRunError(code);
        }

        const message = error instanceof ArchiveRejectedError ? error.message : undefined;
        await failRun(db, runId, code, message);
        log.warn({ errorCode: code }, 'index run failed');
      } finally {
        if (directory !== null) {
          await rm(directory, { recursive: true, force: true }).catch((error: unknown) => {
            log.warn(
              { reason: error instanceof Error ? error.message : 'unknown' },
              'could not remove the snapshot directory',
            );
          });
        }
      }
    },
  };
}
