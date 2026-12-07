import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IndexRunErrorCode } from '@codeatlas/shared';
import type { ParseStatus, Prisma } from '../../generated/prisma/client.js';
import { recordActivity } from '../../lib/activity.js';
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
import { CHUNKER_VERSION, parseFile, type ParsedFile } from '../parsing/index.js';
import { detectLanguage, inspectContent } from './filter.js';
import { failRun, RUN_ERROR_MESSAGES } from './runs.js';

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
  blobSha: string;
  parseStatus: ParseStatus;
}

/**
 * Whether a file's symbols and chunks have to be built: it is new, its content changed,
 * it was never parsed (or not successfully), or the chunking rules changed since.
 */
function needsParsing(
  state: FileState,
  previous: PreviousFile | undefined,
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
}

export interface IndexOrchestrator {
  /**
   * Performs an index run: downloads the tracked branch's snapshot, decides which files
   * to index, parses the ones that changed and records files, symbols and chunks. Safe to call again for the same run; a run that is no
   * longer active is left alone.
   *
   * Ends the run itself, as completed or failed. The one exception is a failure that may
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
  const { db, logger, github, limits } = deps;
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
      if (file.localPath !== null) {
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
    repositoryId: string,
    rechunkAll: boolean,
    states: readonly SnapshotState[],
    onProgress: (done: number) => void,
  ): Promise<void> {
    const previous = new Map(
      (
        await db.file.findMany({
          where: { repositoryId },
          select: { path: true, blobSha: true, parseStatus: true },
        })
      ).map((row) => [row.path, row]),
    );

    let done = 0;
    let chunks = 0;
    for (const state of states) {
      if (state.localPath !== null && needsParsing(state, previous.get(state.path), rechunkAll)) {
        const parsed = await parseQuietly(state);
        chunks += parsed?.chunks.length ?? 0;
        if (chunks > maxChunks) {
          throw new RunFailure('REPO_TOO_LARGE');
        }
        await writeFile(parsedPath(state.localPath), JSON.stringify(parsed));
        await rm(state.localPath, { force: true });
      }
      done += 1;
      onProgress(done);
    }
  }

  /** The parsed form of a file: from the parsing stage, or made now if that stage skipped it. */
  async function loadParsed(state: SnapshotState): Promise<ParsedFile | null> {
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
    return JSON.parse(stored) as ParsedFile | null;
  }

  /**
   * Makes the index match the snapshot and ends the run, in one transaction, so a reader
   * never sees half of an index: `files` rows are added, updated and removed (unchanged
   * files keep their IDs), and the symbols and chunks of every file that needed parsing
   * are replaced.
   */
  async function persist(
    runId: string,
    repositoryId: string,
    headCommitSha: string,
    rechunkAll: boolean,
    states: readonly SnapshotState[],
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

        for (const batch of batches(removedIds)) {
          // Their symbols and chunks go with them.
          await tx.file.deleteMany({ where: { id: { in: batch } } });
        }
        for (const batch of batches(staleIds)) {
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
        for (const { id: fileId, state } of targets) {
          const parsed = await loadParsed(state);
          const status: ParseStatus = parsed === null ? 'error' : parsed.parseStatus;
          outcomes.set(status, [...(outcomes.get(status) ?? []), fileId]);
          if (parsed === null) {
            parseErrors += 1;
            continue;
          }
          parserFailures += parsed.parserFailed ? 1 : 0;
          redactions += parsed.redactions;

          const symbolIds = parsed.symbols.map(() => uuidv7());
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

        const symbols = await tx.codeSymbol.count({ where: { repositoryId } });
        const chunks = await tx.codeChunk.count({ where: { repositoryId } });
        if (chunks > maxChunks) {
          // Nothing of this run is kept; the previous index stays as it was.
          throw new RunFailure('REPO_TOO_LARGE');
        }

        const changed = created.length + updated.length + removedIds.length;
        const indexable = states.filter((state) => state.parseStatus !== 'skipped').length;
        const now = new Date();

        const ended = await tx.indexRun.updateMany({
          where: { id: runId, status: 'running' },
          data: {
            status: 'completed',
            stage: null,
            filesTotal: states.length,
            filesProcessed: states.length,
            filesChanged: changed,
            finishedAt: now,
          },
        });
        if (ended.count === 0) {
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
          },
        });
        await recordActivity(tx, {
          repositoryId,
          type: 'index.completed',
          data: {
            runId,
            headCommitSha,
            filesTotal: states.length,
            filesChanged: changed,
            symbols,
            chunks,
          },
        });
        return {
          changed,
          indexable,
          parsedFiles: targets.length,
          parserFailures,
          parseErrors,
          redactions,
          symbols,
          chunks,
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

        const archive = await source.openArchive(headCommitSha);
        const snapshot = await extractArchive(
          Readable.fromWeb(archive),
          directory,
          limits,
          (seen) => {
            progress.report(seen);
          },
        );
        await progress.settle();

        await updateRun(runId, {
          stage: 'filtering',
          filesTotal: snapshot.length,
          filesProcessed: 0,
        });
        const states = await filterSnapshot(snapshot, (done) => {
          progress.report(done);
        });
        await progress.settle();

        // A change to the chunking rules means every file is cut anew, changed or not.
        const rechunkAll = repository.chunkerVersion !== CHUNKER_VERSION;
        await updateRun(runId, { stage: 'parsing', filesProcessed: 0 });
        await parseSnapshot(repository.id, rechunkAll, states, (done) => {
          progress.report(done);
        });
        await progress.settle();

        await updateRun(runId, { stage: 'finalizing', filesProcessed: states.length });
        const totals = await persist(runId, repository.id, headCommitSha, rechunkAll, states);

        // Numbers only: what the files are called and what they contain stays out of the log.
        log.info({ files: states.length, headCommitSha, ...totals }, 'index run completed');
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
