import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import type { SkipReason } from '@codeatlas/shared';
import { extract as tarExtract } from 'tar-stream';
import { skipReasonForPath } from './filter.js';
import { createBlobHasher, gitBlobSha } from './hash.js';

/** The snapshot is not something CodeAtlas will index: malformed, unsafe or over a limit. */
export class ArchiveRejectedError extends Error {
  constructor(
    readonly code: 'UNSAFE_ARCHIVE' | 'REPO_TOO_LARGE',
    message: string,
  ) {
    super(message);
    this.name = 'ArchiveRejectedError';
  }
}

/** The download broke off before the snapshot was complete. Worth another attempt. */
export class ArchiveDownloadError extends Error {
  constructor() {
    super('The snapshot download was interrupted');
    this.name = 'ArchiveDownloadError';
  }
}

/** One file of the snapshot. */
export interface SnapshotFile {
  /** Path inside the repository, with `/` separators. */
  path: string;
  sizeBytes: number;
  /** Git blob SHA-1 of the content. */
  blobSha: string;
  /** Set when the file's path, type or size already rules it out. */
  skipReason: SkipReason | null;
  /** Where the content was written; `null` for skipped files, whose content is not kept. */
  localPath: string | null;
  /**
   * What the content rules said about this very content in an earlier run, when it was not
   * fetched again (an incremental run). Absent when the content is to be looked at.
   */
  carried?: { skipReason: SkipReason | null; lineCount: number };
}

export interface ArchiveLimits {
  /** Larger files are listed but their content is not kept. */
  maxFileBytes: number;
  /** Most files whose content may be kept. */
  maxFiles: number;
  /** Most bytes the unpacked snapshot may have. */
  maxArchiveBytes: number;
}

/** Listed files of any kind are capped at this multiple of `maxFiles`. */
export const ENTRY_LIMIT_FACTOR = 5;
const MAX_PATH_LENGTH = 4096;
/** Room for tar's own headers and padding on top of the content. */
const TAR_OVERHEAD_PER_ENTRY = 2048;

function tooLarge(message: string): ArchiveRejectedError {
  return new ArchiveRejectedError('REPO_TOO_LARGE', message);
}

function unsafe(message: string): ArchiveRejectedError {
  return new ArchiveRejectedError('UNSAFE_ARCHIVE', message);
}

/**
 * The refusals a snapshot earns by breaking a limit, in the same words whichever way the
 * snapshot was read (a downloaded archive, or GitHub's list of the commit's files).
 */
export const limitErrors = {
  size: (limits: ArchiveLimits) =>
    tooLarge(
      `The repository is larger than the limit of ${String(
        Math.floor(limits.maxArchiveBytes / (1024 * 1024)),
      )} MB`,
    ),
  entries: (limits: ArchiveLimits) =>
    tooLarge(`The repository has more than ${String(limits.maxFiles * ENTRY_LIMIT_FACTOR)} files`),
  files: (limits: ArchiveLimits) =>
    tooLarge(`The repository has more than ${String(limits.maxFiles)} files to index`),
  duplicate: () => unsafe('The snapshot lists the same path twice'),
};

/**
 * Splits a path into its segments, refusing names no git tree can contain, which only a
 * tampered snapshot would have. A trailing slash (a directory entry) is allowed.
 */
export function safeSegments(name: string): string[] {
  if (name.length === 0 || name.length > MAX_PATH_LENGTH || name.includes('\0')) {
    throw unsafe('The snapshot contains an entry with an invalid name');
  }
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw unsafe('The snapshot contains an absolute path');
  }
  const segments = name.split('/');
  // A directory entry ends with a slash.
  if (segments[segments.length - 1] === '') {
    segments.pop();
  }
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw unsafe('The snapshot contains a path that leaves the repository');
  }
  return segments;
}

/** Splits an entry name into the archive's top-level directory and the path below it. */
function splitEntryName(name: string): { root: string; path: string } {
  const [root = '', ...rest] = safeSegments(name);
  return { root, path: rest.join('/') };
}

/**
 * Unpacks a gzip-compressed tar snapshot of a repository, as GitHub serves it, into
 * `directory`, and returns every file it lists.
 *
 * Nothing in the archive decides where anything is written: kept files are stored under
 * sequence numbers, so an entry name can never reach outside `directory`, links are never
 * created, and names that differ only in case cannot overwrite each other. Files ruled out
 * by their path or size (credentials among them) pass through a hash and are not kept.
 *
 * Throws `ArchiveRejectedError` for an archive that is malformed, contains something a
 * git tree cannot, or exceeds a limit; `ArchiveDownloadError` if `source` fails.
 */
export async function extractArchive(
  source: Readable,
  directory: string,
  limits: ArchiveLimits,
  onProgress?: (filesSeen: number) => void,
): Promise<SnapshotFile[]> {
  const gunzip = createGunzip();
  const extract = tarExtract();

  const maxEntries = limits.maxFiles * ENTRY_LIMIT_FACTOR;
  const maxUnpackedBytes = limits.maxArchiveBytes + maxEntries * TAR_OVERHEAD_PER_ENTRY;

  // The first failure anywhere in the chain ends the extraction with that error.
  let failure: Error | null = null;
  function fail(error: Error): void {
    failure ??= error;
    extract.destroy(failure);
  }

  let unpackedBytes = 0;
  source.on('error', () => {
    fail(new ArchiveDownloadError());
  });
  gunzip.on('error', () => {
    fail(unsafe('The snapshot is not a valid gzip archive'));
  });
  // Counted where the data leaves the decompressor, so padding and anything else that is
  // not file content cannot grow without bound either.
  gunzip.on('data', (chunk: Buffer) => {
    unpackedBytes += chunk.length;
    if (unpackedBytes > maxUnpackedBytes) {
      fail(limitErrors.size(limits));
    }
  });
  source.pipe(gunzip).pipe(extract);

  const files: SnapshotFile[] = [];
  const seen = new Set<string>();
  let root: string | null = null;
  let contentBytes = 0;
  let kept = 0;

  try {
    for await (const entry of extract) {
      const header = entry.header;
      const type = header.type ?? 'file';
      const name = splitEntryName(header.name);

      root ??= name.root;
      if (name.root !== root) {
        throw unsafe('The snapshot has more than one top-level directory');
      }

      if (type === 'directory' || name.path === '') {
        entry.resume();
        continue;
      }
      if (type !== 'file' && type !== 'contiguous-file' && type !== 'symlink') {
        throw unsafe('The snapshot contains a link or device entry');
      }
      if (seen.has(name.path)) {
        throw limitErrors.duplicate();
      }
      seen.add(name.path);
      if (files.length >= maxEntries) {
        throw limitErrors.entries(limits);
      }

      if (type === 'symlink') {
        // Git stores a symbolic link as a blob holding the target path. It is listed and
        // never created on disk.
        const target = Buffer.from(header.linkname ?? '', 'utf8');
        entry.resume();
        files.push({
          path: name.path,
          sizeBytes: target.length,
          blobSha: gitBlobSha(target),
          skipReason: 'symlink',
          localPath: null,
        });
        continue;
      }

      const sizeBytes = header.size ?? 0;
      contentBytes += sizeBytes;
      if (contentBytes > limits.maxArchiveBytes) {
        throw limitErrors.size(limits);
      }

      const skipReason = skipReasonForPath(name.path, sizeBytes, limits.maxFileBytes);
      // The library's typings describe an entry's chunks loosely; they are buffers.
      const content = entry as AsyncIterable<Buffer>;
      const hasher = createBlobHasher(sizeBytes);

      if (skipReason !== null) {
        for await (const chunk of content) {
          hasher.update(chunk);
        }
        files.push({
          path: name.path,
          sizeBytes,
          blobSha: hasher.digest('hex'),
          skipReason,
          localPath: null,
        });
      } else {
        kept += 1;
        if (kept > limits.maxFiles) {
          throw limitErrors.files(limits);
        }
        // At most `maxFileBytes`, checked above, so holding it in memory is bounded.
        const chunks: Buffer[] = [];
        for await (const chunk of content) {
          hasher.update(chunk);
          chunks.push(chunk);
        }
        const localPath = path.join(directory, String(kept));
        await writeFile(localPath, Buffer.concat(chunks));
        files.push({
          path: name.path,
          sizeBytes,
          blobSha: hasher.digest('hex'),
          skipReason: null,
          localPath,
        });
      }

      onProgress?.(files.length);
    }
  } catch (error) {
    // A failure recorded by `fail` is the cause; what the iterator then throws is its echo.
    throw (
      failure ??
      (error instanceof ArchiveRejectedError
        ? error
        : unsafe('The snapshot is not a valid tar archive'))
    );
  } finally {
    source.unpipe(gunzip);
    source.destroy();
    gunzip.destroy();
    extract.destroy();
  }

  // A download cut short after the last complete entry ends the iteration without an error.
  if (failure !== null) {
    // `failure` is assigned from event handlers, which the compiler cannot follow.
    throw failure as Error;
  }
  return files;
}
