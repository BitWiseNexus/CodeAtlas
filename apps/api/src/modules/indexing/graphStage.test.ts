import { mkdtemp, rm } from 'node:fs/promises';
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
import type { IndexOrchestrator } from './orchestrator.js';

const SNAPSHOT: Record<string, string> = {
  'tsconfig.json':
    '{\n  // Aliases.\n  "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } },\n}\n',
  'src/main.ts': [
    "import express from 'express';",
    "import { greet } from './greet';",
    "import { format } from '@/util/format';",
    "import { later } from './later';",
    '',
    'export function main() {',
    '  express();',
    '  greet();',
    '  format();',
    '  later();',
    '}',
    '',
  ].join('\n'),
  'src/greet.ts': [
    'export function greet(): string {',
    '  return helper();',
    '}',
    '',
    'function helper(): string {',
    "  return 'hi';",
    '}',
    '',
  ].join('\n'),
  'src/util/format.ts': "export function format(): string {\n  return '';\n}\n",
  'app/run.py': [
    'import os',
    'from .tools import build',
    '',
    'def run():',
    '    shout()',
    '    return build(os.getcwd())',
    '',
  ].join('\n'),
  'app/tools.py': 'def build(target):\n    return target\n\ndef shout():\n    pass\n',
  'README.md': "# Sample\n\nimport nothing from './here'\n",
  '.env': "import secret from './secret'\n",
};

const IMPORTS = [
  'app/run.py:1 import os -> package os',
  'app/run.py:2 import .tools {build} -> app/tools.py',
  'src/main.ts:1 import express {default as express} -> package express',
  'src/main.ts:2 import ./greet {greet} -> src/greet.ts',
  'src/main.ts:3 import @/util/format {format} -> src/util/format.ts',
  'src/main.ts:4 import ./later {later} -> nowhere',
];

const USES = [
  'app/run.py#run:5 call shout -> app/tools.py#shout (name_match)',
  'app/run.py#run:6 call build -> app/tools.py#build (import_resolved)',
  'app/run.py#run:6 call os.getcwd -> - (unresolved)',
  'src/greet.ts#greet:2 call helper -> src/greet.ts#helper (same_file)',
  'src/main.ts#main:10 call later -> - (unresolved)',
  'src/main.ts#main:7 call express -> - (unresolved)',
  'src/main.ts#main:8 call greet -> src/greet.ts#greet (import_resolved)',
  'src/main.ts#main:9 call format -> src/util/format.ts#format (import_resolved)',
];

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

  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codeatlas-graph-test-'));
  orchestrator = createTestOrchestrator(ctx, github, { tempRoot });
  ({ agent } = await signIn(ctx.app, github));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

afterAll(async () => {
  await ctx.close();
});

function snapshot(files: Record<string, string>): Promise<Buffer> {
  return buildArchive(
    Object.entries(files).map(([filePath, content]) => ({ path: filePath, content })),
  );
}

/** Connects the repository and carries out its first run. */
async function indexOnce(files: Record<string, string> = SNAPSHOT) {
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
  files: Record<string, string>,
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

/** Everything stored about the edges of a repository, with rows by what they describe. */
async function edgesOf(repositoryId: string) {
  const files = await ctx.db.file.findMany({ where: { repositoryId } });
  const pathOf = new Map(files.map((file) => [file.id, file.path]));
  const symbols = await ctx.db.codeSymbol.findMany({ where: { repositoryId } });
  const symbolOf = new Map(
    symbols.map((symbol) => [
      symbol.id,
      `${pathOf.get(symbol.fileId) ?? '?'}#${symbol.qualifiedName}`,
    ]),
  );
  const dependencies = await ctx.db.fileDependency.findMany({ where: { repositoryId } });
  const references = await ctx.db.symbolReference.findMany({ where: { repositoryId } });

  const describeImport = (row: (typeof dependencies)[number]) => {
    const names = row.importedNames.length === 0 ? '' : ` {${row.importedNames.join(', ')}}`;
    const target =
      row.targetFileId === null
        ? row.isExternal
          ? `package ${row.externalPackage ?? '(none)'}`
          : 'nowhere'
        : (pathOf.get(row.targetFileId) ?? '?');
    return `${pathOf.get(row.sourceFileId) ?? '?'}:${String(row.line)} ${row.kind} ${row.specifier}${names} -> ${target}`;
  };
  const describeUse = (row: (typeof references)[number]) => {
    const source =
      row.sourceSymbolId === null
        ? (pathOf.get(row.sourceFileId) ?? '?')
        : (symbolOf.get(row.sourceSymbolId) ?? '?');
    const target = row.targetSymbolId === null ? '-' : (symbolOf.get(row.targetSymbolId) ?? '?');
    return `${source}:${String(row.line)} ${row.kind} ${row.targetName} -> ${target} (${row.resolution})`;
  };

  return {
    dependencies,
    references,
    imports: dependencies.map(describeImport).sort(),
    uses: references.map(describeUse).sort(),
    /** The row of the import or use whose description starts with the given text. */
    importRow(start: string) {
      const row = dependencies.find((candidate) => describeImport(candidate).startsWith(start));
      if (row === undefined) {
        throw new Error(`No import starting with ${start}`);
      }
      return row;
    },
    useRow(start: string) {
      const row = references.find((candidate) => describeUse(candidate).startsWith(start));
      if (row === undefined) {
        throw new Error(`No use starting with ${start}`);
      }
      return row;
    },
  };
}

const idsOf = (rows: { id: string }[]): string[] => rows.map((row) => row.id).sort();

describe('the graph stage', () => {
  it('records where the imports of every parsed file lead', async () => {
    const { repositoryId } = await indexOnce();

    const edges = await edgesOf(repositoryId);
    expect(edges.imports).toEqual(IMPORTS);
    expect(edges.importRow('src/main.ts:4')).toMatchObject({
      repositoryId,
      targetFileId: null,
      isExternal: false,
      externalPackage: null,
      importedNames: ['later'],
    });
    expect(edges.importRow('src/main.ts:1')).toMatchObject({
      targetFileId: null,
      isExternal: true,
      externalPackage: 'express',
    });
  });

  it('records the uses of names with the symbol each leads to', async () => {
    const { repositoryId } = await indexOnce();

    const edges = await edgesOf(repositoryId);
    expect(edges.uses).toEqual(USES);
    for (const row of edges.references) {
      expect(row.repositoryId).toBe(repositoryId);
      expect(row.targetSymbolId === null).toBe(row.resolution === 'unresolved');
    }
  });

  it('records nothing for files that are not parsed or are left out', async () => {
    const { repositoryId } = await indexOnce();

    const edges = await edgesOf(repositoryId);
    const sources = new Set(edges.imports.map((line) => line.slice(0, line.indexOf(':'))));
    expect([...sources].sort()).toEqual(['app/run.py', 'src/main.ts']);
    expect(JSON.stringify(edges.dependencies)).not.toContain('secret');
  });

  it('reports how many edges there are, and logs numbers only', async () => {
    const { repositoryId, runId } = await indexOnce();

    const event = await ctx.db.activityEvent.findFirstOrThrow({
      where: { repositoryId, type: 'index.completed' },
    });
    expect(event.data).toMatchObject({
      runId,
      dependencies: IMPORTS.length,
      references: USES.length,
    });
    const logged = logLines.join('');
    expect(logged).toContain(`"dependencies":${String(IMPORTS.length)}`);
    expect(logged).toContain(`"references":${String(USES.length)}`);
    expect(logged).not.toContain('express');
    expect(logged).not.toContain('greet');
    expect(logged).not.toContain('src/main.ts');
  });
});

describe('indexing again', () => {
  it('leaves every edge as it is when nothing changed', async () => {
    const { repositoryId } = await indexOnce();
    const before = await edgesOf(repositoryId);

    const runId = await indexAgain(repositoryId, SNAPSHOT);

    expect(await ctx.db.indexRun.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
      status: 'completed',
      filesChanged: 0,
    });
    const after = await edgesOf(repositoryId);
    expect(after.dependencies).toEqual(before.dependencies);
    expect(after.references).toEqual(before.references);
  });

  it('points the edges of unchanged files at the new symbols of a changed one', async () => {
    const { repositoryId } = await indexOnce();
    const before = await edgesOf(repositoryId);

    await indexAgain(repositoryId, {
      ...SNAPSHOT,
      'src/greet.ts': "// Rewritten.\nexport function greet(): string {\n  return 'hello';\n}\n",
    });

    const after = await edgesOf(repositoryId);
    expect(after.imports).toEqual(IMPORTS);
    // `helper` is gone, and with it the one use `greet.ts` had.
    expect(after.uses).toEqual(USES.filter((line) => !line.startsWith('src/greet.ts')));

    // The rows of `main.ts`, which did not change, are the same rows.
    const use = after.useRow('src/main.ts#main:8 call greet');
    const useBefore = before.useRow('src/main.ts#main:8 call greet');
    expect(use.id).toBe(useBefore.id);
    expect(use.targetSymbolId).not.toBe(useBefore.targetSymbolId);
    expect(after.importRow('src/main.ts:2')).toEqual(before.importRow('src/main.ts:2'));
    // No use is left pointing at a symbol that no longer exists.
    const symbolIds = new Set(
      (await ctx.db.codeSymbol.findMany({ where: { repositoryId }, select: { id: true } })).map(
        (symbol) => symbol.id,
      ),
    );
    for (const row of after.references) {
      expect(row.targetSymbolId === null || symbolIds.has(row.targetSymbolId)).toBe(true);
    }
  });

  it('lets the edges to a removed file lead nowhere', async () => {
    const { repositoryId } = await indexOnce();
    const before = await edgesOf(repositoryId);

    const next = { ...SNAPSHOT };
    delete next['src/greet.ts'];
    await indexAgain(repositoryId, next);

    const after = await edgesOf(repositoryId);
    expect(after.imports).toContain('src/main.ts:2 import ./greet {greet} -> nowhere');
    expect(after.uses).toContain('src/main.ts#main:8 call greet -> - (unresolved)');
    expect(after.uses.some((line) => line.startsWith('src/greet.ts'))).toBe(false);
    expect(after.importRow('src/main.ts:2')).toMatchObject({
      id: before.importRow('src/main.ts:2').id,
      targetFileId: null,
      isExternal: false,
    });
    expect(after.imports).toHaveLength(IMPORTS.length);
    expect(after.uses).toHaveLength(USES.length - 1);
  });

  it('resolves a broken import once the file it names exists', async () => {
    const { repositoryId } = await indexOnce();
    const before = await edgesOf(repositoryId);

    await indexAgain(repositoryId, {
      ...SNAPSHOT,
      'src/later.ts': 'export function later() {}\n',
    });

    const after = await edgesOf(repositoryId);
    expect(after.imports).toContain('src/main.ts:4 import ./later {later} -> src/later.ts');
    expect(after.uses).toContain(
      'src/main.ts#main:10 call later -> src/later.ts#later (import_resolved)',
    );
    expect(after.importRow('src/main.ts:4').id).toBe(before.importRow('src/main.ts:4').id);
    expect(after.useRow('src/main.ts#main:10').id).toBe(before.useRow('src/main.ts#main:10').id);
  });

  it('drops a match by name once a second symbol has the name', async () => {
    const { repositoryId } = await indexOnce();

    await indexAgain(repositoryId, {
      ...SNAPSHOT,
      'app/other.py': 'def shout():\n    pass\n',
    });

    expect((await edgesOf(repositoryId)).uses).toContain(
      'app/run.py#run:5 call shout -> - (unresolved)',
    );
  });

  it('keeps the import of a file that is no longer indexed, and loses what it defined', async () => {
    const { repositoryId } = await indexOnce();

    await indexAgain(repositoryId, {
      ...SNAPSHOT,
      'app/tools.py': `# @generated by a tool\n${SNAPSHOT['app/tools.py'] ?? ''}`,
      'src/main.ts': `// @generated by a tool\n${SNAPSHOT['src/main.ts'] ?? ''}`,
    });

    const after = await edgesOf(repositoryId);
    // The file is still in the repository; only its content is not indexed.
    expect(after.imports).toEqual([
      'app/run.py:1 import os -> package os',
      'app/run.py:2 import .tools {build} -> app/tools.py',
    ]);
    expect(after.uses).toEqual([
      'app/run.py#run:5 call shout -> - (unresolved)',
      'app/run.py#run:6 call build -> - (unresolved)',
      'app/run.py#run:6 call os.getcwd -> - (unresolved)',
      'src/greet.ts#greet:2 call helper -> src/greet.ts#helper (same_file)',
    ]);
  });

  it('follows a change of the path aliases in files that did not change', async () => {
    const { repositoryId } = await indexOnce();
    const before = await edgesOf(repositoryId);

    await indexAgain(repositoryId, {
      ...SNAPSHOT,
      'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./lib/*"] } } }\n',
    });

    const after = await edgesOf(repositoryId);
    expect(after.imports).toContain('src/main.ts:3 import @/util/format {format} -> nowhere');
    expect(after.uses).toContain('src/main.ts#main:9 call format -> - (unresolved)');
    expect(after.importRow('src/main.ts:3').id).toBe(before.importRow('src/main.ts:3').id);

    // And back again.
    await indexAgain(repositoryId, SNAPSHOT);
    const restored = await edgesOf(repositoryId);
    expect(restored.imports).toEqual(IMPORTS);
    expect(restored.uses).toEqual(USES);
  });

  it('builds every edge anew when the parsing rules have changed', async () => {
    const { repositoryId } = await indexOnce();
    const before = await edgesOf(repositoryId);
    await ctx.db.repository.update({ where: { id: repositoryId }, data: { chunkerVersion: 2 } });
    // What a repository indexed before the graph existed has: files and symbols, no edges.
    await ctx.db.fileDependency.deleteMany({ where: { repositoryId } });
    await ctx.db.symbolReference.deleteMany({ where: { repositoryId } });

    await indexAgain(repositoryId, SNAPSHOT);

    const after = await edgesOf(repositoryId);
    expect(after.imports).toEqual(IMPORTS);
    expect(after.uses).toEqual(USES);
    const oldIds = new Set(idsOf(before.dependencies));
    expect(after.dependencies.some((row) => oldIds.has(row.id))).toBe(false);
  });

  it('leaves the edges as they were when the run fails', async () => {
    const { repositoryId } = await indexOnce();
    const before = await edgesOf(repositoryId);
    const chunks = await ctx.db.codeChunk.count({ where: { repositoryId } });
    const strict = createTestOrchestrator(ctx, github, { tempRoot, maxChunks: chunks });

    // More chunks than allowed, and changes that would move edges if they were kept.
    const runId = await indexAgain(
      repositoryId,
      {
        ...SNAPSHOT,
        'src/greet.ts': 'export function greet() {}\n',
        'src/later.ts': 'export function later() {}\n',
        'src/more.ts': 'export function more() {}\n',
        'app/other.py': 'def shout():\n    pass\n',
      },
      strict,
    );

    expect(await ctx.db.indexRun.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
      status: 'failed',
      errorCode: 'REPO_TOO_LARGE',
    });
    const after = await edgesOf(repositoryId);
    expect(after.dependencies).toEqual(before.dependencies);
    expect(after.references).toEqual(before.references);
  });
});

describe('disconnecting', () => {
  it('removes the edges with the repository', async () => {
    const { repositoryId } = await indexOnce();
    expect(await ctx.db.fileDependency.count()).toBe(IMPORTS.length);

    await agent.delete(`${REPOSITORIES}/${repositoryId}`).set(CSRF_HEADERS).expect(204);

    expect(await ctx.db.fileDependency.count()).toBe(0);
    expect(await ctx.db.symbolReference.count()).toBe(0);
  });
});
