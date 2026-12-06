import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { archiveOf, buildArchive, buildTar, type ArchiveEntry } from '../../../test/archives.js';
import {
  ArchiveDownloadError,
  ArchiveRejectedError,
  extractArchive,
  type ArchiveLimits,
  type SnapshotFile,
} from './archive.js';
import { gitBlobSha } from './hash.js';

const LIMITS: ArchiveLimits = {
  maxFileBytes: 10_000,
  maxFiles: 100,
  maxArchiveBytes: 1_000_000,
};

/** A directory of this test's own; the snapshot goes into `out` inside it. */
let sandbox: string;
let out: string;

beforeEach(async () => {
  sandbox = await mkdtemp(path.join(os.tmpdir(), 'codeatlas-archive-test-'));
  out = path.join(sandbox, 'out');
  await mkdir(out);
});

afterEach(async () => {
  await rm(sandbox, { recursive: true, force: true });
});

/** The archive as a stream that delivers it in small pieces, like a download does. */
function streamOf(archive: Buffer, chunkSize = 700): Readable {
  const chunks: Buffer[] = [];
  for (let start = 0; start < archive.length; start += chunkSize) {
    chunks.push(archive.subarray(start, start + chunkSize));
  }
  return Readable.from(chunks);
}

function extract(archive: Buffer, limits: ArchiveLimits = LIMITS): Promise<SnapshotFile[]> {
  return extractArchive(streamOf(archive), out, limits);
}

function byPath(files: readonly SnapshotFile[]): Map<string, SnapshotFile> {
  return new Map(files.map((file) => [file.path, file]));
}

async function expectRejected(
  archive: Buffer | Promise<Buffer>,
  code: 'UNSAFE_ARCHIVE' | 'REPO_TOO_LARGE',
  limits: ArchiveLimits = LIMITS,
): Promise<ArchiveRejectedError> {
  let caught: unknown;
  try {
    await extract(await archive, limits);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ArchiveRejectedError);
  const error = caught as ArchiveRejectedError;
  expect(error.code).toBe(code);
  return error;
}

/** Nothing may ever be written anywhere but inside the directory handed to the extractor. */
async function expectNothingOutside(): Promise<void> {
  expect(await readdir(sandbox)).toEqual(['out']);
}

describe('extractArchive', () => {
  it('lists every file with its path below the top-level directory, size and git blob hash', async () => {
    const files = await extract(
      await archiveOf({
        'README.md': '# Hello\n',
        'src/index.ts': 'export const answer = 42;\n',
        'src/deep/nested/util.ts': 'export {};\n',
        'empty.txt': '',
      }),
    );

    expect(files.map((file) => file.path)).toEqual([
      'README.md',
      'src/index.ts',
      'src/deep/nested/util.ts',
      'empty.txt',
    ]);
    const index = byPath(files).get('src/index.ts');
    expect(index).toMatchObject({
      sizeBytes: 26,
      blobSha: gitBlobSha(Buffer.from('export const answer = 42;\n')),
      skipReason: null,
    });
    // The empty blob, as git knows it.
    expect(byPath(files).get('empty.txt')?.blobSha).toBe(
      'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
    );
  });

  it('writes kept files under sequence numbers, never under names from the archive', async () => {
    const files = await extract(
      await archiveOf({ 'src/a.ts': 'const a = 1;\n', 'src/b.ts': 'const b = 2;\n' }),
    );

    expect((await readdir(out)).sort()).toEqual(['1', '2']);
    for (const file of files) {
      expect(file.localPath).not.toBeNull();
      expect(path.dirname(file.localPath ?? '')).toBe(out);
    }
    expect(await readFile(files[0]?.localPath ?? '', 'utf8')).toBe('const a = 1;\n');
    expect(await readFile(files[1]?.localPath ?? '', 'utf8')).toBe('const b = 2;\n');
    await expectNothingOutside();
  });

  it('keeps apart names that differ only in case or that Windows cannot hold', async () => {
    const files = await extract(
      await archiveOf({
        'README.md': 'upper\n',
        'readme.md': 'lower\n',
        'aux.ts': 'reserved device name\n',
        'src/what?.ts': 'question mark\n',
        'src/a:b.ts': 'colon\n',
        'trailing.dot./x.ts': 'trailing dot\n',
      }),
    );

    expect(files).toHaveLength(6);
    const contents = await Promise.all(files.map((file) => readFile(file.localPath ?? '', 'utf8')));
    expect(contents).toEqual([
      'upper\n',
      'lower\n',
      'reserved device name\n',
      'question mark\n',
      'colon\n',
      'trailing dot\n',
    ]);
  });

  it('reads paths longer than a classic tar header holds', async () => {
    const long = `${'very-long-directory-name/'.repeat(8)}component.ts`;
    expect(long.length).toBeGreaterThan(155);
    const files = await extract(await archiveOf({ [long]: 'export {};\n' }));
    expect(files.map((file) => file.path)).toEqual([long]);
  });

  it('reads an archive without the global header, and one that is empty', async () => {
    const plain = await buildArchive([{ path: 'a.ts', content: 'a\n' }], {
      withoutGlobalHeader: true,
    });
    expect((await extract(plain)).map((file) => file.path)).toEqual(['a.ts']);

    expect(await extract(await buildArchive([]))).toEqual([]);
  });

  it('lists a symbolic link as skipped, with the hash git gives it, and never creates it', async () => {
    const files = await extract(
      await buildArchive([
        { path: 'real.ts', content: 'export {};\n' },
        { path: 'link-to-real', type: 'symlink', linkname: 'real.ts' },
        { path: 'escape', type: 'symlink', linkname: '../../../../etc/passwd' },
      ]),
    );

    expect(byPath(files).get('link-to-real')).toEqual({
      path: 'link-to-real',
      sizeBytes: 7,
      blobSha: gitBlobSha(Buffer.from('real.ts')),
      skipReason: 'symlink',
      localPath: null,
    });
    expect(byPath(files).get('escape')).toMatchObject({ skipReason: 'symlink', localPath: null });
    // Only the one real file exists on disk.
    expect(await readdir(out)).toEqual(['1']);
    await expectNothingOutside();
  });

  it('never writes the content of files ruled out by path: secrets, dependencies, binaries', async () => {
    const secret = 'DATABASE_PASSWORD=hunter2-do-not-store\n';
    const files = await extract(
      await archiveOf({
        '.env': secret,
        'certs/server.pem': '-----BEGIN PRIVATE KEY-----\nhunter2-do-not-store\n',
        'node_modules/pkg/index.js': 'module.exports = "hunter2-do-not-store";\n',
        'package-lock.json': '{"hunter2-do-not-store": true}\n',
        'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        'src/app.ts': 'export const app = 1;\n',
      }),
    );

    const listed = byPath(files);
    expect(listed.get('.env')).toEqual({
      path: '.env',
      sizeBytes: Buffer.byteLength(secret),
      // Hashed in passing, which is what change detection needs.
      blobSha: gitBlobSha(Buffer.from(secret)),
      skipReason: 'secret_file',
      localPath: null,
    });
    expect(listed.get('certs/server.pem')?.skipReason).toBe('secret_file');
    expect(listed.get('node_modules/pkg/index.js')?.skipReason).toBe('excluded_directory');
    expect(listed.get('package-lock.json')?.skipReason).toBe('lockfile');
    expect(listed.get('logo.png')?.skipReason).toBe('binary');

    const written = await readdir(out);
    expect(written).toEqual(['1']);
    for (const name of written) {
      expect(await readFile(path.join(out, name), 'utf8')).not.toContain('hunter2');
    }
  });

  it('lists a file over the size limit without keeping it', async () => {
    const big = 'x'.repeat(LIMITS.maxFileBytes + 1);
    const files = await extract(await archiveOf({ 'src/big.ts': big, 'src/ok.ts': 'ok\n' }));

    expect(byPath(files).get('src/big.ts')).toEqual({
      path: 'src/big.ts',
      sizeBytes: big.length,
      blobSha: gitBlobSha(Buffer.from(big)),
      skipReason: 'too_large',
      localPath: null,
    });
    expect(await readdir(out)).toEqual(['1']);
  });

  it('reports progress as files go by', async () => {
    const seen: number[] = [];
    await extractArchive(
      streamOf(await archiveOf({ 'a.ts': 'a\n', 'b.ts': 'b\n', 'c.png': 'c' })),
      out,
      LIMITS,
      (count) => seen.push(count),
    );
    expect(seen).toEqual([1, 2, 3]);
  });

  describe('rejects as unsafe', () => {
    const cases: [string, ArchiveEntry[]][] = [
      ['a path that climbs out with ..', [{ path: '../evil.ts', content: 'x' }]],
      ['a path with .. in the middle', [{ path: 'src/../../evil.ts', content: 'x' }]],
      ['a name that is nothing but ..', [{ path: '..', content: 'x', raw: true }]],
      [
        'a raw name outside any top-level directory',
        [{ path: '../evil.ts', content: 'x', raw: true }],
      ],
      ['an absolute path', [{ path: '/etc/cron.d/evil', content: 'x', raw: true }]],
      ['a Windows drive path', [{ path: 'C:/Windows/evil.ts', content: 'x', raw: true }]],
      ['an empty path segment', [{ path: 'src//evil.ts', content: 'x' }]],
      ['a dot segment', [{ path: 'src/./evil.ts', content: 'x' }]],
      ['a hard link', [{ path: 'evil', type: 'link', linkname: '/etc/passwd' }]],
      ['a character device', [{ path: 'dev/null', type: 'character-device' }]],
      ['a block device', [{ path: 'dev/sda', type: 'block-device' }]],
      ['a named pipe', [{ path: 'pipe', type: 'fifo' }]],
      [
        'the same path twice',
        [
          { path: 'src/a.ts', content: 'first' },
          { path: 'src/a.ts', content: 'second' },
        ],
      ],
      [
        'a second top-level directory',
        [
          { path: 'src/a.ts', content: 'x' },
          { path: 'another-root/b.ts', content: 'x', raw: true },
        ],
      ],
    ];

    it.each(cases)('%s', async (_name, entries) => {
      const error = await expectRejected(
        buildArchive([{ path: 'ok.ts', content: 'fine\n' }, ...entries]),
        'UNSAFE_ARCHIVE',
      );
      // The message is CodeAtlas's own wording and never quotes the entry.
      expect(error.message).not.toContain('evil');
      expect(error.message).not.toContain('passwd');
      await expectNothingOutside();
    });

    it('data that is not gzip', async () => {
      await expectRejected(Buffer.from('<html>Not an archive</html>'.repeat(50)), 'UNSAFE_ARCHIVE');
    });

    it('gzip data that is not a tar archive', async () => {
      const garbage = Buffer.alloc(4096, 0x41);
      await expectRejected(gzipSync(garbage), 'UNSAFE_ARCHIVE');
    });

    it('an archive that ends in the middle of a file', async () => {
      const tar = await buildTar([{ path: 'src/a.ts', content: 'x'.repeat(5000) }]);
      await expectRejected(gzipSync(tar.subarray(0, 2048)), 'UNSAFE_ARCHIVE');
    });
  });

  describe('rejects as too large', () => {
    it('file content beyond the archive limit', async () => {
      const limits = { ...LIMITS, maxArchiveBytes: 1000 };
      const error = await expectRejected(
        archiveOf({ 'a.ts': 'a'.repeat(600), 'b.ts': 'b'.repeat(600) }),
        'REPO_TOO_LARGE',
        limits,
      );
      expect(error.message).toMatch(/larger than the limit/);
    });

    it('content that compresses to almost nothing (a decompression bomb)', async () => {
      // 20 MB of zeros is about 20 KB compressed.
      const bomb = await archiveOf({ 'zeros.ts': Buffer.alloc(20 * 1024 * 1024) });
      expect(bomb.length).toBeLessThan(100 * 1024);
      await expectRejected(bomb, 'REPO_TOO_LARGE', { ...LIMITS, maxArchiveBytes: 1024 * 1024 });
      expect(await readdir(out)).toEqual([]);
    });

    it('skipped content counts towards the archive limit too', async () => {
      const limits = { ...LIMITS, maxArchiveBytes: 1000 };
      await expectRejected(
        archiveOf({ 'node_modules/a.js': 'a'.repeat(600), 'logo.png': 'b'.repeat(600) }),
        'REPO_TOO_LARGE',
        limits,
      );
    });

    it('more files to index than the limit', async () => {
      const limits = { ...LIMITS, maxFiles: 2 };
      const error = await expectRejected(
        archiveOf({ 'a.ts': 'a', 'b.ts': 'b', 'c.ts': 'c' }),
        'REPO_TOO_LARGE',
        limits,
      );
      expect(error.message).toBe('The repository has more than 2 files to index');
    });

    it('more entries of any kind than five times the file limit', async () => {
      const limits = { ...LIMITS, maxFiles: 2 };
      const images = Object.fromEntries(
        Array.from({ length: 11 }, (_unused, index) => [`img/${String(index)}.png`, 'x']),
      );
      const error = await expectRejected(archiveOf(images), 'REPO_TOO_LARGE', limits);
      expect(error.message).toBe('The repository has more than 10 files');
    });

    it('an archive padded with entries that carry no content', async () => {
      const limits = { ...LIMITS, maxFiles: 1, maxArchiveBytes: 1000 };
      const directories: ArchiveEntry[] = Array.from({ length: 40 }, (_unused, index) => ({
        path: `d${String(index)}/`,
        type: 'directory',
      }));
      await expectRejected(buildArchive(directories), 'REPO_TOO_LARGE', limits);
    });

    it('accepts an archive exactly at the limits', async () => {
      const limits = { maxFileBytes: 500, maxFiles: 2, maxArchiveBytes: 1000 };
      const files = await extract(
        await archiveOf({ 'a.ts': 'a'.repeat(500), 'b.ts': 'b'.repeat(500) }),
        limits,
      );
      expect(files.map((file) => file.skipReason)).toEqual([null, null]);
    });
  });

  describe('when the download fails', () => {
    it('throws ArchiveDownloadError if the stream breaks off', async () => {
      const archive = await archiveOf({ 'a.ts': 'a'.repeat(5000), 'b.ts': 'b'.repeat(5000) });
      const source = new Readable({ read() {} });
      source.push(archive.subarray(0, Math.floor(archive.length / 2)));
      setImmediate(() => source.destroy(new TypeError('terminated')));

      await expect(extractArchive(source, out, LIMITS)).rejects.toBeInstanceOf(
        ArchiveDownloadError,
      );
    });

    it('throws ArchiveDownloadError if the stream fails before any data', async () => {
      const source = new Readable({ read() {} });
      setImmediate(() => source.destroy(new TypeError('fetch failed')));

      await expect(extractArchive(source, out, LIMITS)).rejects.toBeInstanceOf(
        ArchiveDownloadError,
      );
    });
  });

  it('stops reading the source once the archive is rejected', async () => {
    const archive = await buildArchive([
      { path: '../evil.ts', content: 'x' },
      ...Array.from({ length: 50 }, (_unused, index) => ({
        path: `src/f${String(index)}.ts`,
        content: 'y'.repeat(2000),
      })),
    ]);
    const source = streamOf(archive, 256);

    await expect(extractArchive(source, out, LIMITS)).rejects.toBeInstanceOf(ArchiveRejectedError);
    expect(source.destroyed).toBe(true);
  });
});
