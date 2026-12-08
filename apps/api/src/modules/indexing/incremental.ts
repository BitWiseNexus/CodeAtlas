import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SkipReason } from '@codeatlas/shared';
import type { ParseStatus } from '../../generated/prisma/client.js';
import type { RepositorySource, RepositoryTree } from '../github/index.js';
import { isScriptConfig } from '../graph/resolve.js';
import {
  ArchiveDownloadError,
  ENTRY_LIMIT_FACTOR,
  limitErrors,
  safeSegments,
  type ArchiveLimits,
  type SnapshotFile,
} from './archive.js';
import { skipReasonForPath } from './filter.js';
import { gitBlobSha } from './hash.js';

/**
 * More files to fetch than this, and one download of the whole snapshot is cheaper than
 * a request per file (and kinder to the GitHub rate limit).
 */
export const MAX_INCREMENTAL_FETCHES = 200;
/** A project config larger than this is not read for import aliases. */
export const MAX_CONFIG_BYTES = 256 * 1024;
/** Files fetched from GitHub at the same time. */
const FETCH_CONCURRENCY = 8;
/** Git's mode for a symbolic link: a blob holding the target path. */
const SYMLINK_MODE = '120000';
/** Reasons for leaving a file out that the content decided; the same content decides the same. */
const CONTENT_SKIP_REASONS: ReadonlySet<string> = new Set<SkipReason>([
  'binary',
  'generated',
  'minified',
]);
/** An attribute that makes GitHub's download differ from the commit's tree. */
const EXPORT_ATTRIBUTE = /\bexport-(?:ignore|subst)\b/;

/** Why a run that was to read only what changed downloads the whole snapshot instead. */
export type FallbackReason =
  /** Nothing is indexed yet, so there is nothing to compare with. */
  | 'no_index'
  /** The chunking rules changed since: every file is parsed again anyway. */
  | 'chunker_version'
  /** GitHub's list of the commit's files was cut short. */
  | 'tree_truncated'
  /** So many files changed that one download is cheaper. */
  | 'too_many_changes'
  /** `.gitattributes` uses `export-ignore` or `export-subst`, which only the download honours. */
  | 'export_attributes';

/** What the previous index holds about a file. */
export interface IndexedFile {
  blobSha: string;
  parseStatus: ParseStatus;
  skipReason: string | null;
  lineCount: number;
}

/** A file of the commit, with whether its content has to be fetched. */
export interface PlannedFile extends Omit<SnapshotFile, 'localPath'> {
  fetch: boolean;
  /** A `.gitattributes` file, read first to see whether the shortcut may be taken. */
  attributes: boolean;
}

export interface IncrementalPlan {
  files: PlannedFile[];
  /** Files compared with the previous index by their content hash. */
  changes: { added: number; modified: number; removed: number };
  /** Files whose content will be fetched. */
  fetches: number;
}

export type PlanOutcome =
  ({ kind: 'plan' } & IncrementalPlan) | { kind: 'fallback'; reason: FallbackReason };

function isAttributesFile(filePath: string): boolean {
  return filePath === '.gitattributes' || filePath.endsWith('/.gitattributes');
}

/**
 * Whether what the previous index says about a file's content still holds: the content is
 * the same, and it was either indexed successfully or left out for what it contains.
 */
function canCarry(before: IndexedFile | undefined, blobSha: string): before is IndexedFile {
  if (before?.blobSha !== blobSha) {
    return false;
  }
  return before.skipReason === null
    ? before.parseStatus === 'parsed' || before.parseStatus === 'fallback'
    : CONTENT_SKIP_REASONS.has(before.skipReason);
}

/**
 * Works out, from GitHub's list of a commit's files and what the previous index holds,
 * which files have to be fetched: those that are new or changed and pass the rules that
 * need only a path and a size, plus files whose earlier result cannot be reused. Every
 * other file keeps what the previous index said about it.
 *
 * Applies the same limits, in the same words, as reading a downloaded snapshot, so a
 * repository is refused the same way whichever way it is read. Nothing is fetched here.
 */
export function planIncremental(
  tree: RepositoryTree,
  previous: ReadonlyMap<string, IndexedFile>,
  limits: ArchiveLimits,
): PlanOutcome {
  if (tree.truncated) {
    return { kind: 'fallback', reason: 'tree_truncated' };
  }
  const maxEntries = limits.maxFiles * ENTRY_LIMIT_FACTOR;
  const files: PlannedFile[] = [];
  const seen = new Set<string>();
  let contentBytes = 0;
  let kept = 0;
  let added = 0;
  let modified = 0;

  for (const entry of tree.entries) {
    safeSegments(entry.path);
    // Directories are implied by the files in them; a submodule is not part of the
    // snapshot GitHub serves either.
    if (entry.type !== 'blob') {
      continue;
    }
    if (seen.has(entry.path)) {
      throw limitErrors.duplicate();
    }
    seen.add(entry.path);
    if (files.length >= maxEntries) {
      throw limitErrors.entries(limits);
    }

    const before = previous.get(entry.path);
    if (before === undefined) {
      added += 1;
    } else if (before.blobSha !== entry.sha) {
      modified += 1;
    }
    const sizeBytes = entry.size ?? 0;
    const common = { path: entry.path, sizeBytes, blobSha: entry.sha, attributes: false };

    if (entry.mode === SYMLINK_MODE) {
      files.push({ ...common, skipReason: 'symlink', fetch: false });
      continue;
    }
    contentBytes += sizeBytes;
    if (contentBytes > limits.maxArchiveBytes) {
      throw limitErrors.size(limits);
    }
    const skipReason = skipReasonForPath(entry.path, sizeBytes, limits.maxFileBytes);
    if (skipReason !== null) {
      // Never fetched: secret files among them are not even read.
      files.push({ ...common, skipReason, fetch: false });
      continue;
    }
    kept += 1;
    if (kept > limits.maxFiles) {
      throw limitErrors.files(limits);
    }
    if (canCarry(before, entry.sha)) {
      files.push({
        ...common,
        skipReason: null,
        fetch: false,
        carried: {
          // Checked by `canCarry`: one of the content reasons, or none.
          skipReason: before.skipReason as SkipReason | null,
          lineCount: before.lineCount,
        },
      });
    } else {
      files.push({ ...common, skipReason: null, fetch: true });
    }
  }

  const removed = [...previous.keys()].filter((filePath) => !seen.has(filePath)).length;
  const changes = { added, modified, removed };
  let fetches = files.filter((file) => file.fetch).length;
  if (fetches > MAX_INCREMENTAL_FETCHES) {
    return { kind: 'fallback', reason: 'too_many_changes' };
  }

  if (fetches > 0 || added + modified + removed > 0) {
    for (const file of files) {
      if (file.skipReason !== null || file.fetch) {
        continue;
      }
      // Where imports lead depends on the project configs, so files parsed in this run
      // need them; and `.gitattributes` decides whether this shortcut may be taken at all.
      const config = isScriptConfig(file.path) && file.sizeBytes <= MAX_CONFIG_BYTES;
      if (config || isAttributesFile(file.path)) {
        file.fetch = true;
        delete file.carried;
        fetches += 1;
      }
    }
  }
  for (const file of files) {
    file.attributes = file.fetch && isAttributesFile(file.path);
  }
  return { kind: 'plan', files, changes, fetches };
}

/**
 * Fetches the planned files from GitHub into `directory`, under sequence numbers like a
 * downloaded snapshot, and checks each against its hash. `.gitattributes` files come first:
 * if one uses an export attribute, nothing else is fetched and `null` says to download the
 * snapshot instead.
 */
export async function fetchPlanned(
  source: Pick<RepositorySource, 'getBlob'>,
  plan: IncrementalPlan,
  directory: string,
  onProgress?: (fetched: number) => void,
): Promise<SnapshotFile[] | null> {
  const contents = new Map<PlannedFile, string>();
  let sequence = 0;
  let fetched = 0;

  async function fetchOne(file: PlannedFile): Promise<Uint8Array> {
    const content = await source.getBlob(file.blobSha);
    // The hash names the content; anything else is not what the tree listed.
    if (content.byteLength !== file.sizeBytes || gitBlobSha(content) !== file.blobSha) {
      throw new ArchiveDownloadError();
    }
    sequence += 1;
    const localPath = path.join(directory, String(sequence));
    await writeFile(localPath, content);
    contents.set(file, localPath);
    fetched += 1;
    onProgress?.(fetched);
    return content;
  }

  const attributes = plan.files.filter((file) => file.attributes);
  for (const file of attributes) {
    const content = await fetchOne(file);
    if (EXPORT_ATTRIBUTE.test(Buffer.from(content).toString('utf8'))) {
      return null;
    }
  }

  const queue = plan.files.filter((file) => file.fetch && !file.attributes);
  let next = 0;
  let failed = false;
  async function work(): Promise<void> {
    while (!failed && next < queue.length) {
      const file = queue[next];
      next += 1;
      if (file !== undefined) {
        try {
          await fetchOne(file);
        } catch (error) {
          // The others stop too: the run is over, and its directory is about to go.
          failed = true;
          throw error;
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, queue.length) }, work));

  return plan.files.map((planned) => ({
    path: planned.path,
    sizeBytes: planned.sizeBytes,
    blobSha: planned.blobSha,
    skipReason: planned.skipReason,
    localPath: contents.get(planned) ?? null,
    ...(planned.carried === undefined ? {} : { carried: planned.carried }),
  }));
}
