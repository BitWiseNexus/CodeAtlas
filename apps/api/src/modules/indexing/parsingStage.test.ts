import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { indexRunResponseSchema } from '@codeatlas/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildArchive } from '../../../test/archives.js';
import {
  createTestContext,
  CSRF_HEADERS,
  resetDatabase,
  resetRedis,
  type TestContext,
} from '../../../test/context.js';
import {
  createFakeGithub,
  OCTOCAT,
  type FakeGithub,
  type FakeInstallation,
  type FakeRepository,
} from '../../../test/fakeGithub.js';
import {
  connectRepository,
  createTestOrchestrator,
  installationIdFor,
  REPOSITORIES,
  type Agent,
} from '../../../test/indexing.js';
import { signIn } from '../../../test/signIn.js';
import { createLogger } from '../../lib/logger.js';
import { CHUNKER_VERSION } from '../parsing/index.js';
import type { IndexOrchestrator } from './orchestrator.js';

const TOKEN = `ghp_${'a1B2c3D4e5'.repeat(4)}`;

const SERVICE = [
  "import { helper } from './helper';",
  '',
  '/** Greets people. */',
  'export class Greeter {',
  '  constructor(private readonly name: string) {}',
  '',
  '  greet(): string {',
  '    return helper(this.name);',
  '  }',
  '}',
  '',
  'export function make(name: string): Greeter {',
  '  return new Greeter(name);',
  '}',
  '',
].join('\n');

const SNAPSHOT: Record<string, string | Buffer> = {
  'src/service.ts': SERVICE,
  'src/helper.ts': 'export const helper = (name: string) => `Hello ${name}`;\n',
  'tools/build.py': 'def build(target):\n    """Builds it."""\n    return target\n',
  'web/App.jsx': 'export function App() {\n  return <main>Hi</main>;\n}\n',
  'README.md': '# Sample\n\nA sample repository.\n',
  'main.go': 'package main\n\nfunc main() {}\n',
  'config/settings.ts': `export const settings = {\n  apiToken: '${TOKEN}',\n};\n`,
  'src/broken.ts': 'export function ok() {}\nclass {{{ oops (\n',
  '.env': 'API_KEY=hunter2-never-store-this\n',
  'assets/logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]),
  'node_modules/dep/index.js': 'module.exports = function dep() {};\n',
};

function snapshot(files: Record<string, string | Buffer> = SNAPSHOT): Promise<Buffer> {
  return buildArchive(
    Object.entries(files).map(([filePath, content]) => ({ path: filePath, content })),
  );
}

let ctx: TestContext;
let github: FakeGithub;
let tempRoot: string;
let orchestrator: IndexOrchestrator;
let agent: Agent;
const logLines: string[] = [];

let installation: FakeInstallation;
let repo: FakeRepository;

beforeAll(async () => {
  const logger = createLogger(
    { NODE_ENV: 'test', LOG_LEVEL: 'debug' },
    'worker',
    new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logLines.push(chunk.toString());
        callback();
      },
    }),
  );
  ctx = await createTestContext({ fetch: (...args) => github.fetch(...args), logger });
});

beforeEach(async () => {
  await resetDatabase(ctx.db);
  await resetRedis(ctx.redis);
  logLines.length = 0;
  ctx.queue.jobs.length = 0;

  github = createFakeGithub();
  repo = github.addRepository({ owner: 'octocat', name: 'sample', private: true });
  installation = github.install({ account: OCTOCAT, repositories: [repo] });

  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codeatlas-parsing-test-'));
  orchestrator = createTestOrchestrator(ctx, github, { tempRoot });
  ({ agent } = await signIn(ctx.app, github));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

afterAll(async () => {
  await ctx.close();
});

/** Connects the repository and carries out its first run. */
async function indexOnce(files: Record<string, string | Buffer> = SNAPSHOT) {
  github.push(repo, await snapshot(files));
  const repository = await connectRepository(agent, {
    installationId: await installationIdFor(agent, installation),
    githubRepoId: repo.id,
  });
  const runId = repository.latestRun?.id ?? '';
  await orchestrator.run(runId, { finalAttempt: false });
  return { repositoryId: repository.id, runId };
}

/** Pushes a new snapshot and indexes it with a run started by hand. */
async function indexAgain(
  repositoryId: string,
  files: Record<string, string | Buffer>,
  runner: IndexOrchestrator = orchestrator,
): Promise<string> {
  github.push(repo, await snapshot(files));
  const response = await agent
    .post(`${REPOSITORIES}/${repositoryId}/index-runs`)
    .set(CSRF_HEADERS)
    .send({});
  const runId = indexRunResponseSchema.parse(response.body).data.id;
  await runner.run(runId, { finalAttempt: true });
  return runId;
}

async function fileOf(repositoryId: string, filePath: string) {
  return ctx.db.file.findUniqueOrThrow({
    where: { repositoryId_path: { repositoryId, path: filePath } },
    include: {
      symbols: { orderBy: [{ startLine: 'asc' }, { endLine: 'desc' }] },
      chunks: { orderBy: { startLine: 'asc' } },
    },
  });
}

describe('the parsing stage', () => {
  it('records the symbols of parsed files with their parents', async () => {
    const { repositoryId } = await indexOnce();

    const service = await fileOf(repositoryId, 'src/service.ts');
    expect(service.parseStatus).toBe('parsed');
    expect(
      service.symbols.map((symbol) => ({
        kind: symbol.kind,
        qualifiedName: symbol.qualifiedName,
        lines: [symbol.startLine, symbol.endLine],
        isExported: symbol.isExported,
      })),
    ).toEqual([
      { kind: 'class', qualifiedName: 'Greeter', lines: [4, 10], isExported: true },
      { kind: 'method', qualifiedName: 'Greeter.constructor', lines: [5, 5], isExported: true },
      { kind: 'method', qualifiedName: 'Greeter.greet', lines: [7, 9], isExported: true },
      { kind: 'function', qualifiedName: 'make', lines: [12, 14], isExported: true },
    ]);

    const [greeter, constructor, greet, make] = service.symbols;
    expect(greeter).toMatchObject({
      repositoryId,
      parentSymbolId: null,
      signature: 'class Greeter',
      docstring: 'Greets people.',
    });
    expect(constructor?.parentSymbolId).toBe(greeter?.id);
    expect(greet?.parentSymbolId).toBe(greeter?.id);
    expect(make?.signature).toBe('function make(name: string): Greeter');
  });

  it('records chunks that follow the structure and point at their symbols', async () => {
    const { repositoryId } = await indexOnce();

    const service = await fileOf(repositoryId, 'src/service.ts');
    const byId = new Map(service.symbols.map((symbol) => [symbol.id, symbol.name]));
    expect(
      service.chunks.map((chunk) => ({
        type: chunk.chunkType,
        lines: [chunk.startLine, chunk.endLine],
        symbol: chunk.symbolId === null ? null : byId.get(chunk.symbolId),
      })),
    ).toEqual([
      { type: 'module_preamble', lines: [1, 2], symbol: null },
      { type: 'class', lines: [3, 11], symbol: 'Greeter' },
      { type: 'function', lines: [12, 14], symbol: 'make' },
    ]);
    expect(service.chunks[1]).toMatchObject({
      repositoryId,
      contextHeader: [
        '// File: src/service.ts',
        '// Symbol: Greeter (exported class)',
        '// Signature: class Greeter',
        '// Uses: helper',
      ].join('\n'),
    });
    for (const chunk of service.chunks) {
      expect(chunk.tokenEstimate).toBe(Math.ceil(chunk.content.length / 4));
      expect(chunk.contentHash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('covers every line of every indexed file with exactly one chunk, word for word', async () => {
    const { repositoryId } = await indexOnce();

    for (const filePath of [
      'src/service.ts',
      'src/helper.ts',
      'tools/build.py',
      'web/App.jsx',
      'README.md',
      'main.go',
      'src/broken.ts',
    ]) {
      const file = await fileOf(repositoryId, filePath);
      const original = String(SNAPSHOT[filePath]).split('\n').slice(0, -1);
      expect(file.lineCount).toBe(original.length);

      let next = 1;
      for (const chunk of file.chunks) {
        expect(chunk.startLine).toBe(next);
        expect(chunk.content).toBe(original.slice(chunk.startLine - 1, chunk.endLine).join('\n'));
        next = chunk.endLine + 1;
      }
      expect(next).toBe(original.length + 1);
    }
  });

  it('parses each supported language and chunks the rest as text', async () => {
    const { repositoryId } = await indexOnce();
    const summary = async (filePath: string) => {
      const file = await fileOf(repositoryId, filePath);
      return {
        status: file.parseStatus,
        symbols: file.symbols.map((symbol) => `${symbol.kind} ${symbol.name}`),
        chunks: file.chunks.map((chunk) => chunk.chunkType),
      };
    };

    expect(await summary('tools/build.py')).toEqual({
      status: 'parsed',
      symbols: ['function build'],
      chunks: ['function'],
    });
    expect(await summary('web/App.jsx')).toEqual({
      status: 'parsed',
      symbols: ['function App'],
      chunks: ['function'],
    });
    expect(await summary('README.md')).toEqual({
      status: 'fallback',
      symbols: [],
      chunks: ['doc'],
    });
    expect(await summary('main.go')).toEqual({ status: 'fallback', symbols: [], chunks: ['text'] });
  });

  it('still indexes a file with syntax errors', async () => {
    const { repositoryId } = await indexOnce();

    const broken = await fileOf(repositoryId, 'src/broken.ts');
    expect(broken.parseStatus).toBe('parsed');
    expect(broken.symbols.map((symbol) => symbol.name)).toEqual(['ok']);
    expect(broken.chunks.length).toBeGreaterThan(0);
  });

  it('stores nothing of files that are left out', async () => {
    const { repositoryId } = await indexOnce();

    for (const filePath of ['.env', 'assets/logo.png', 'node_modules/dep/index.js']) {
      const file = await fileOf(repositoryId, filePath);
      expect(file.parseStatus).toBe('skipped');
      expect(file.symbols).toEqual([]);
      expect(file.chunks).toEqual([]);
    }
    const everything = JSON.stringify(await ctx.db.codeChunk.findMany({ where: { repositoryId } }));
    expect(everything).not.toContain('hunter2');
    expect(everything).not.toContain('function dep');
  });

  it('replaces secrets inside indexed files before anything is stored or logged', async () => {
    const { repositoryId } = await indexOnce();

    const settings = await fileOf(repositoryId, 'config/settings.ts');
    expect(settings.chunks.map((chunk) => chunk.content).join('\n')).toBe(
      "export const settings = {\n  apiToken: '[REDACTED]',\n};",
    );
    const stored = JSON.stringify({
      symbols: await ctx.db.codeSymbol.findMany({ where: { repositoryId } }),
      chunks: await ctx.db.codeChunk.findMany({ where: { repositoryId } }),
    });
    const logged = logLines.join('');
    expect(stored).not.toContain(TOKEN);
    expect(logged).not.toContain(TOKEN);
    // The log says how much was found, never what.
    expect(logged).toContain('"redactions":1');
    expect(logged).not.toContain('Greeter');
    expect(logged).not.toContain('src/service.ts');
  });

  it('updates the repository counters and reports them with the run', async () => {
    const { repositoryId, runId } = await indexOnce();

    const symbols = await ctx.db.codeSymbol.count({ where: { repositoryId } });
    const chunks = await ctx.db.codeChunk.count({ where: { repositoryId } });
    expect(symbols).toBe(9);
    expect(chunks).toBe(11);
    expect(
      await ctx.db.repository.findUniqueOrThrow({ where: { id: repositoryId } }),
    ).toMatchObject({
      status: 'ready',
      fileCount: 8,
      symbolCount: symbols,
      chunkCount: chunks,
      chunkerVersion: CHUNKER_VERSION,
    });
    const event = await ctx.db.activityEvent.findFirstOrThrow({
      where: { repositoryId, type: 'index.completed' },
    });
    expect(event.data).toMatchObject({ runId, symbols, chunks });
    expect(await ctx.db.indexRun.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
      status: 'completed',
      stage: null,
    });
  });

  it('leaves nothing behind in the temp directory', async () => {
    await indexOnce();

    expect(await readdir(tempRoot)).toEqual([]);
  });
});

describe('indexing again', () => {
  it('keeps the symbols and chunks of unchanged files and replaces those of changed ones', async () => {
    const { repositoryId } = await indexOnce();
    const before = {
      service: await fileOf(repositoryId, 'src/service.ts'),
      helper: await fileOf(repositoryId, 'src/helper.ts'),
    };

    await indexAgain(repositoryId, {
      ...SNAPSHOT,
      'src/helper.ts':
        'export function helper(name: string) {\n  return name;\n}\nexport const extra = 1;\n',
    });

    const service = await fileOf(repositoryId, 'src/service.ts');
    expect(service.symbols.map((symbol) => symbol.id)).toEqual(
      before.service.symbols.map((symbol) => symbol.id),
    );
    expect(service.chunks.map((chunk) => chunk.id)).toEqual(
      before.service.chunks.map((chunk) => chunk.id),
    );

    const helper = await fileOf(repositoryId, 'src/helper.ts');
    expect(helper.id).toBe(before.helper.id);
    expect(helper.symbols.map((symbol) => `${symbol.kind} ${symbol.name}`)).toEqual([
      'function helper',
      'variable extra',
    ]);
    expect(helper.chunks.map((chunk) => chunk.content).join('\n')).toContain('return name;');
    const oldIds = new Set(before.helper.chunks.map((chunk) => chunk.id));
    expect(helper.chunks.some((chunk) => oldIds.has(chunk.id))).toBe(false);
    // Nothing of the old version is left anywhere.
    expect(
      await ctx.db.codeChunk.count({ where: { content: { contains: 'Hello ${name}' } } }),
    ).toBe(0);
  });

  it('removes the symbols and chunks of files that are gone or no longer indexed', async () => {
    const { repositoryId } = await indexOnce();
    const helper = await fileOf(repositoryId, 'src/helper.ts');
    const build = await fileOf(repositoryId, 'tools/build.py');
    expect(build.chunks.length).toBeGreaterThan(0);

    const next = { ...SNAPSHOT };
    delete next['src/helper.ts'];
    // Now a generated file: listed, but left out.
    next['tools/build.py'] = '# @generated by a tool\ndef build(target):\n    return target\n';
    await indexAgain(repositoryId, next);

    expect(await ctx.db.codeChunk.count({ where: { fileId: helper.id } })).toBe(0);
    expect(await ctx.db.codeSymbol.count({ where: { fileId: helper.id } })).toBe(0);
    const after = await fileOf(repositoryId, 'tools/build.py');
    expect(after).toMatchObject({ id: build.id, parseStatus: 'skipped', skipReason: 'generated' });
    expect(after.symbols).toEqual([]);
    expect(after.chunks).toEqual([]);

    const repository = await ctx.db.repository.findUniqueOrThrow({ where: { id: repositoryId } });
    expect(repository.symbolCount).toBe(await ctx.db.codeSymbol.count({ where: { repositoryId } }));
    expect(repository.chunkCount).toBe(await ctx.db.codeChunk.count({ where: { repositoryId } }));
  });

  it('indexes a file again once it is no longer left out', async () => {
    const { repositoryId } = await indexOnce({
      ...SNAPSHOT,
      'tools/build.py': '# @generated by a tool\ndef build(target):\n    return target\n',
    });
    expect((await fileOf(repositoryId, 'tools/build.py')).chunks).toEqual([]);

    await indexAgain(repositoryId, SNAPSHOT);

    const build = await fileOf(repositoryId, 'tools/build.py');
    expect(build.parseStatus).toBe('parsed');
    expect(build.symbols.map((symbol) => symbol.name)).toEqual(['build']);
  });

  it('parses files that an earlier version recorded without parsing them', async () => {
    const { repositoryId } = await indexOnce();
    // The state a repository indexed before parsing existed is in.
    await ctx.db.codeChunk.deleteMany({ where: { repositoryId } });
    await ctx.db.codeSymbol.deleteMany({ where: { repositoryId } });
    await ctx.db.file.updateMany({
      where: { repositoryId, parseStatus: { not: 'skipped' } },
      data: { parseStatus: 'pending' },
    });

    const runId = await indexAgain(repositoryId, SNAPSHOT);

    expect(await ctx.db.indexRun.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
      status: 'completed',
      filesChanged: 0,
    });
    expect((await fileOf(repositoryId, 'src/service.ts')).symbols).toHaveLength(4);
    expect(await ctx.db.file.count({ where: { repositoryId, parseStatus: 'pending' } })).toBe(0);
    expect(await ctx.db.codeChunk.count({ where: { repositoryId } })).toBe(11);
  });

  it('cuts every file anew when the chunking rules have changed', async () => {
    const { repositoryId } = await indexOnce();
    const before = await ctx.db.codeChunk.findMany({
      where: { repositoryId },
      select: { id: true },
    });
    await ctx.db.repository.update({ where: { id: repositoryId }, data: { chunkerVersion: 0 } });

    await indexAgain(repositoryId, SNAPSHOT);

    const after = await ctx.db.codeChunk.findMany({
      where: { repositoryId },
      select: { id: true },
    });
    const oldIds = new Set(before.map((chunk) => chunk.id));
    expect(after).toHaveLength(before.length);
    expect(after.some((chunk) => oldIds.has(chunk.id))).toBe(false);
    expect(
      (await ctx.db.repository.findUniqueOrThrow({ where: { id: repositoryId } })).chunkerVersion,
    ).toBe(CHUNKER_VERSION);
  });
});

describe('the chunk limit', () => {
  it('fails the first run with REPO_TOO_LARGE and stores nothing', async () => {
    github.push(repo, await snapshot());
    const repository = await connectRepository(agent, {
      installationId: await installationIdFor(agent, installation),
      githubRepoId: repo.id,
    });
    const strict = createTestOrchestrator(ctx, github, { tempRoot, maxChunks: 3 });

    await strict.run(repository.latestRun?.id ?? '', { finalAttempt: false });

    expect(
      await ctx.db.indexRun.findUniqueOrThrow({ where: { id: repository.latestRun?.id ?? '' } }),
    ).toMatchObject({ status: 'failed', errorCode: 'REPO_TOO_LARGE' });
    expect(await ctx.db.file.count({ where: { repositoryId: repository.id } })).toBe(0);
    expect(await ctx.db.codeChunk.count({ where: { repositoryId: repository.id } })).toBe(0);
    expect(
      await ctx.db.repository.findUniqueOrThrow({ where: { id: repository.id } }),
    ).toMatchObject({ status: 'failed' });
    expect(await readdir(tempRoot)).toEqual([]);
  });

  it('counts chunks already stored, and leaves the earlier index in place when a later run exceeds it', async () => {
    const { repositoryId } = await indexOnce();
    const chunksBefore = await ctx.db.codeChunk.count({ where: { repositoryId } });
    // Enough for what the changed file alone produces, not for the whole repository.
    const strict = createTestOrchestrator(ctx, github, { tempRoot, maxChunks: chunksBefore });

    const runId = await indexAgain(
      repositoryId,
      { ...SNAPSHOT, 'src/more.ts': 'export function more() {}\n' },
      strict,
    );

    expect(await ctx.db.indexRun.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
      status: 'failed',
      errorCode: 'REPO_TOO_LARGE',
    });
    expect(await ctx.db.codeChunk.count({ where: { repositoryId } })).toBe(chunksBefore);
    expect(await ctx.db.file.count({ where: { repositoryId, path: 'src/more.ts' } })).toBe(0);
    expect(
      await ctx.db.repository.findUniqueOrThrow({ where: { id: repositoryId } }),
    ).toMatchObject({
      status: 'ready',
    });
  });
});

describe('disconnecting', () => {
  it('removes symbols and chunks with the repository', async () => {
    const { repositoryId } = await indexOnce();

    await agent.delete(`${REPOSITORIES}/${repositoryId}`).set(CSRF_HEADERS).expect(204);

    expect(await ctx.db.codeSymbol.count()).toBe(0);
    expect(await ctx.db.codeChunk.count()).toBe(0);
  });
});
