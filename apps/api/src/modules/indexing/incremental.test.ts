import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RepositoryTree, TreeEntry } from '../github/index.js';
import { ArchiveDownloadError, ArchiveRejectedError, type ArchiveLimits } from './archive.js';
import { gitBlobSha } from './hash.js';
import {
  fetchPlanned,
  MAX_INCREMENTAL_FETCHES,
  planIncremental,
  type IncrementalPlan,
  type IndexedFile,
  type PlanOutcome,
} from './incremental.js';

const LIMITS: ArchiveLimits = { maxFileBytes: 1_000, maxFiles: 1_000, maxArchiveBytes: 1_000_000 };

/** Content by path; the tree lists each with the hash and size of its content. */
function treeOf(
  files: Record<string, string>,
  extra: TreeEntry[] = [],
  truncated = false,
): RepositoryTree {
  return {
    truncated,
    entries: [
      ...Object.entries(files).map(([filePath, content]): TreeEntry => ({
        path: filePath,
        mode: '100644',
        type: 'blob',
        sha: gitBlobSha(Buffer.from(content)),
        size: Buffer.byteLength(content),
      })),
      ...extra,
    ],
  };
}

function indexed(content: string, overrides: Partial<IndexedFile> = {}): IndexedFile {
  return {
    blobSha: gitBlobSha(Buffer.from(content)),
    parseStatus: 'parsed',
    skipReason: null,
    lineCount: content.split('\n').length - 1,
    ...overrides,
  };
}

function expectPlan(outcome: PlanOutcome): IncrementalPlan {
  if (outcome.kind !== 'plan') {
    throw new Error(`Expected a plan, got a fallback (${outcome.reason})`);
  }
  return outcome;
}

function fetched(plan: IncrementalPlan): string[] {
  return plan.files.filter((file) => file.fetch).map((file) => file.path);
}

const A = 'export const a = 1;\n';
const B = 'export const b = 2;\n';

describe('planIncremental', () => {
  it('classifies files against the previous index and fetches only new and changed ones', () => {
    const previous = new Map([
      ['src/a.ts', indexed(A)],
      ['src/b.ts', indexed('export const b = 1;\n')],
      ['src/gone.ts', indexed('gone\n')],
    ]);
    const plan = expectPlan(
      planIncremental(
        treeOf({ 'src/a.ts': A, 'src/b.ts': B, 'src/new.ts': 'new\n' }, [
          { path: 'src', mode: '040000', type: 'tree', sha: 'a'.repeat(40), size: null },
        ]),
        previous,
        LIMITS,
      ),
    );

    expect(plan.changes).toEqual({ added: 1, modified: 1, removed: 1 });
    expect(fetched(plan)).toEqual(['src/b.ts', 'src/new.ts']);
    expect(plan.fetches).toBe(2);
    // Directories are not files; the unchanged file keeps what the index said about it.
    expect(plan.files.map((file) => file.path)).toEqual(['src/a.ts', 'src/b.ts', 'src/new.ts']);
    expect(plan.files[0]).toMatchObject({ carried: { skipReason: null, lineCount: 1 } });
  });

  it('never fetches what the path or the size rules out, and lists links without content', () => {
    const plan = expectPlan(
      planIncremental(
        treeOf(
          {
            '.env': 'API_KEY=hunter2\n',
            'node_modules/x/index.js': 'x\n',
            'package-lock.json': '{}\n',
            'src/huge.ts': 'y'.repeat(LIMITS.maxFileBytes + 1),
          },
          [
            { path: 'docs/latest', mode: '120000', type: 'blob', sha: 'b'.repeat(40), size: 12 },
            { path: 'vendored', mode: '160000', type: 'commit', sha: 'c'.repeat(40), size: null },
          ],
        ),
        new Map([['README.md', indexed('# Hi\n')]]),
        LIMITS,
      ),
    );

    expect(fetched(plan)).toEqual([]);
    expect(plan.files.map((file) => [file.path, file.skipReason])).toEqual([
      ['.env', 'secret_file'],
      ['node_modules/x/index.js', 'excluded_directory'],
      ['package-lock.json', 'lockfile'],
      ['src/huge.ts', 'too_large'],
      ['docs/latest', 'symlink'],
    ]);
    expect(plan.changes).toEqual({ added: 5, modified: 0, removed: 1 });
  });

  it('reuses a verdict on unchanged content, but fetches files whose earlier result cannot be reused', () => {
    const binary = 'A\u0000B';
    const previous = new Map([
      [
        'data/blob.txt',
        indexed(binary, { parseStatus: 'skipped', skipReason: 'binary', lineCount: 0 }),
      ],
      ['src/broken.ts', indexed(A, { parseStatus: 'error' })],
      ['src/old.ts', indexed(B, { parseStatus: 'pending' })],
      ['src/notes.md', indexed('# Notes\n', { parseStatus: 'fallback' })],
      // Left out for its size before, under a lower limit.
      ['src/big.ts', indexed('z'.repeat(500), { parseStatus: 'skipped', skipReason: 'too_large' })],
    ]);
    const plan = expectPlan(
      planIncremental(
        treeOf({
          'data/blob.txt': binary,
          'src/broken.ts': A,
          'src/old.ts': B,
          'src/notes.md': '# Notes\n',
          'src/big.ts': 'z'.repeat(500),
        }),
        previous,
        LIMITS,
      ),
    );

    expect(plan.changes).toEqual({ added: 0, modified: 0, removed: 0 });
    expect(fetched(plan)).toEqual(['src/broken.ts', 'src/old.ts', 'src/big.ts']);
    expect(plan.files[0]).toMatchObject({
      skipReason: null,
      carried: { skipReason: 'binary', lineCount: 0 },
    });
    expect(plan.files[3]).toMatchObject({ carried: { skipReason: null } });
  });

  it('also fetches project configs and .gitattributes when anything changed, and nothing when nothing did', () => {
    const files = {
      'tsconfig.json': '{}\n',
      '.gitattributes': '* text=auto\n',
      'src/a.ts': A,
    };
    const previous = new Map(Object.entries(files).map(([p, content]) => [p, indexed(content)]));

    const unchanged = expectPlan(planIncremental(treeOf(files), previous, LIMITS));
    expect(fetched(unchanged)).toEqual([]);

    const changed = expectPlan(
      planIncremental(treeOf({ ...files, 'src/a.ts': B }), previous, LIMITS),
    );
    expect(fetched(changed).sort()).toEqual(['.gitattributes', 'src/a.ts', 'tsconfig.json']);
    expect(changed.files.filter((file) => file.attributes).map((file) => file.path)).toEqual([
      '.gitattributes',
    ]);
    // A fetched config is looked at again, not carried.
    expect(changed.files.find((file) => file.path === 'tsconfig.json')?.carried).toBeUndefined();

    // A removed file changes where imports lead too.
    const removed = expectPlan(
      planIncremental(treeOf(files), new Map([...previous, ['src/b.ts', indexed(B)]]), LIMITS),
    );
    expect(fetched(removed).sort()).toEqual(['.gitattributes', 'tsconfig.json']);
  });

  it('falls back when GitHub cut the tree short or too many files changed', () => {
    expect(planIncremental(treeOf({ 'a.ts': A }, [], true), new Map(), LIMITS)).toEqual({
      kind: 'fallback',
      reason: 'tree_truncated',
    });

    const many = Object.fromEntries(
      Array.from({ length: MAX_INCREMENTAL_FETCHES + 1 }, (_, i) => [
        `src/f${String(i)}.ts`,
        `${String(i)}\n`,
      ]),
    );
    expect(planIncremental(treeOf(many), new Map([['x.ts', indexed(A)]]), LIMITS)).toEqual({
      kind: 'fallback',
      reason: 'too_many_changes',
    });
    const exactly = Object.fromEntries(Object.entries(many).slice(1));
    expect(planIncremental(treeOf(exactly), new Map(), LIMITS).kind).toBe('plan');
  });

  it('refuses what a downloaded snapshot would be refused for, in the same words', () => {
    const reject = (tree: RepositoryTree, limits: ArchiveLimits = LIMITS) => {
      try {
        planIncremental(tree, new Map(), limits);
      } catch (error) {
        if (error instanceof ArchiveRejectedError) {
          return [error.code, error.message];
        }
        throw error;
      }
      return null;
    };
    const small = { maxFileBytes: 1_000, maxFiles: 2, maxArchiveBytes: 50 };

    expect(reject(treeOf({ 'a.ts': 'a\n', 'b.ts': 'b\n', 'c.ts': 'c\n' }), small)).toEqual([
      'REPO_TOO_LARGE',
      'The repository has more than 2 files to index',
    ]);
    expect(reject(treeOf({ 'a.ts': 'x'.repeat(51) }), small)).toEqual([
      'REPO_TOO_LARGE',
      'The repository is larger than the limit of 0 MB',
    ]);
    const lockfiles = Object.fromEntries(
      Array.from({ length: 11 }, (_, i) => [`p${String(i)}/yarn.lock`, '']),
    );
    expect(reject(treeOf(lockfiles), small)).toEqual([
      'REPO_TOO_LARGE',
      'The repository has more than 10 files',
    ]);
    expect(reject(treeOf({ '../escape.ts': 'x\n' }))?.[0]).toBe('UNSAFE_ARCHIVE');
    expect(reject(treeOf({ 'a.ts': 'x\n' }, treeOf({ 'a.ts': 'y\n' }).entries))).toEqual([
      'UNSAFE_ARCHIVE',
      'The snapshot lists the same path twice',
    ]);
  });
});

describe('fetchPlanned', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'codeatlas-incremental-test-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  function sourceOf(files: Record<string, string>, tamper = false) {
    const requested: string[] = [];
    const blobs = new Map(
      Object.values(files).map((content) => [gitBlobSha(Buffer.from(content)), content]),
    );
    return {
      requested,
      source: {
        getBlob(sha: string) {
          requested.push(sha);
          const content = blobs.get(sha);
          if (content === undefined) {
            return Promise.reject(new Error('no such blob'));
          }
          return Promise.resolve(new Uint8Array(Buffer.from(tamper ? `${content}!` : content)));
        },
      },
    };
  }

  it('writes each fetched file under a sequence number and leaves the others without content', async () => {
    const files = { 'src/a.ts': A, 'src/b.ts': B };
    const plan = expectPlan(
      planIncremental(treeOf(files), new Map([['src/a.ts', indexed(A)]]), LIMITS),
    );
    const { source, requested } = sourceOf(files);

    const snapshot = await fetchPlanned(source, plan, directory);

    expect(requested).toEqual([gitBlobSha(Buffer.from(B))]);
    expect(await readdir(directory)).toEqual(['1']);
    expect(snapshot).toEqual([
      {
        path: 'src/a.ts',
        sizeBytes: Buffer.byteLength(A),
        blobSha: gitBlobSha(Buffer.from(A)),
        skipReason: null,
        localPath: null,
        carried: { skipReason: null, lineCount: 1 },
      },
      {
        path: 'src/b.ts',
        sizeBytes: Buffer.byteLength(B),
        blobSha: gitBlobSha(Buffer.from(B)),
        skipReason: null,
        localPath: path.join(directory, '1'),
      },
    ]);
    expect(await readFile(path.join(directory, '1'), 'utf8')).toBe(B);
  });

  it('refuses content that does not match its hash', async () => {
    const files = { 'src/b.ts': B };
    const plan = expectPlan(planIncremental(treeOf(files), new Map(), LIMITS));

    await expect(
      fetchPlanned(sourceOf(files, true).source, plan, directory),
    ).rejects.toBeInstanceOf(ArchiveDownloadError);
  });

  it('reads .gitattributes first and fetches nothing else when it uses an export attribute', async () => {
    const files = {
      '.gitattributes': 'docs/ export-ignore\n',
      'src/a.ts': A,
      'src/b.ts': B,
    };
    const plan = expectPlan(planIncremental(treeOf(files), new Map(), LIMITS));
    const { source, requested } = sourceOf(files);

    expect(await fetchPlanned(source, plan, directory)).toBeNull();
    expect(requested).toEqual([gitBlobSha(Buffer.from(files['.gitattributes']))]);

    const plain = { ...files, '.gitattributes': '*.ts text eol=lf\n' };
    const fine = sourceOf(plain);
    const snapshot = await fetchPlanned(
      fine.source,
      expectPlan(planIncremental(treeOf(plain), new Map(), LIMITS)),
      directory,
    );
    expect(snapshot?.filter((file) => file.localPath !== null)).toHaveLength(3);
  });

  it('fetches many files a few at a time and reports progress', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [
        `src/f${String(i)}.ts`,
        `export const v = ${String(i)};\n`,
      ]),
    );
    const plan = expectPlan(planIncremental(treeOf(files), new Map(), LIMITS));
    const progress: number[] = [];

    const snapshot = await fetchPlanned(sourceOf(files).source, plan, directory, (done) =>
      progress.push(done),
    );

    expect(progress.at(-1)).toBe(30);
    expect(new Set(snapshot?.map((file) => file.localPath)).size).toBe(30);
    for (const file of snapshot ?? []) {
      expect(await readFile(file.localPath ?? '', 'utf8')).toBe(files[file.path]);
    }
  });
});
