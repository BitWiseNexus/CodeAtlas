import { gzipSync } from 'node:zlib';
import { pack, type Header } from 'tar-stream';

/** One entry of a test snapshot. */
export interface ArchiveEntry {
  /** Path inside the repository. Placed under the archive's top-level directory unless `raw`. */
  path: string;
  /** File content; ignored for links and directories. */
  content?: string | Buffer;
  type?: Header['type'];
  /** Target of a `symlink` or `link` entry. */
  linkname?: string;
  /** Use `path` as the entry name exactly as given, for crafting names GitHub never sends. */
  raw?: boolean;
}

export interface ArchiveOptions {
  /**
   * The archive's top-level directory, as GitHub names it (`owner-repo-shortsha`).
   * Defaults to `octocat-Hello-World-7fd1a60`.
   */
  root?: string;
  /** Leave out the `pax_global_header` entry GitHub's archives begin with. */
  withoutGlobalHeader?: boolean;
}

export const DEFAULT_ARCHIVE_ROOT = 'octocat-Hello-World-7fd1a60';

/** The uncompressed tar of a snapshot. */
export async function buildTar(
  entries: readonly ArchiveEntry[],
  options: ArchiveOptions = {},
): Promise<Buffer> {
  const root = options.root ?? DEFAULT_ARCHIVE_ROOT;
  const tar = pack();

  tar.entry({ name: `${root}/`, type: 'directory' });

  for (const entry of entries) {
    const name = entry.raw === true ? entry.path : `${root}/${entry.path}`;
    const type = entry.type ?? 'file';
    if (type === 'file' || type === 'contiguous-file') {
      tar.entry({ name, type }, entry.content ?? '');
    } else {
      tar.entry({
        name,
        type,
        ...(entry.linkname === undefined ? {} : { linkname: entry.linkname }),
      });
    }
  }
  tar.finalize();

  const chunks: Buffer[] = options.withoutGlobalHeader === true ? [] : [globalHeader()];
  for await (const chunk of tar) {
    // The library's stream types do not say what a chunk is; it is a buffer.
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * The `pax_global_header` entry that `git archive`, and so GitHub, puts first: an extended
 * header recording the commit. Written by hand because the tar library only reads these.
 */
function globalHeader(): Buffer {
  const body = Buffer.from('52 comment=7fd1a60b01f91b314f59955a4e4d4e80d8edf11d\n', 'ascii');
  const header = Buffer.alloc(512);
  header.write('pax_global_header', 0, 'ascii');
  header.write('0000666\0', 100, 'ascii'); // mode
  header.write('0000000\0', 108, 'ascii'); // uid
  header.write('0000000\0', 116, 'ascii'); // gid
  header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii'); // size
  header.write('00000000000\0', 136, 'ascii'); // mtime
  header.write('        ', 148, 'ascii'); // checksum, counted as spaces
  header.write('g', 156, 'ascii'); // type: global extended header
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');

  const padded = Buffer.alloc(512);
  body.copy(padded);
  return Buffer.concat([header, padded]);
}

/**
 * Builds a gzip-compressed tar the way GitHub serves a repository snapshot: a global
 * extended header, then one top-level directory holding the files.
 */
export async function buildArchive(
  entries: readonly ArchiveEntry[],
  options: ArchiveOptions = {},
): Promise<Buffer> {
  return gzipSync(await buildTar(entries, options));
}

/** Shorthand for a snapshot of plain files: path → content. */
export function archiveOf(files: Record<string, string | Buffer>): Promise<Buffer> {
  return buildArchive(Object.entries(files).map(([path, content]) => ({ path, content })));
}
