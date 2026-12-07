import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import {
  apiErrorSchema,
  fileContentResponseSchema,
  fileDetailResponseSchema,
  fileTreeResponseSchema,
  symbolDetailResponseSchema,
  symbolSearchResponseSchema,
  type FileEntry,
  type FileTree,
  type SymbolMatch,
} from '@codeatlas/shared';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { archiveOf } from '../../../test/archives.js';
import {
  createTestContext,
  resetDatabase,
  resetRedis,
  type TestContext,
} from '../../../test/context.js';
import {
  createFakeGithub,
  HUBOT,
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
import type { IndexOrchestrator } from '../indexing/orchestrator.js';

const UNKNOWN_ID = '0193a5c2-7b1e-7c3a-9f00-000000000001';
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

const USERS = [
  'export class User {}',
  'export function user() {}',
  "export const userName = 'x';",
  'export function getUser() {}',
  'export function superuser() {}',
  'export interface UserOptions {}',
  '',
].join('\n');

const NOTES = Array.from({ length: 150 }, (_, index) => `note ${String(index + 1)}`).join('\n');

const SNAPSHOT: Record<string, string | Buffer> = {
  'src/service.ts': SERVICE,
  'src/helper.ts': 'export const helper = (name: string) => `Hello ${name}`;\n',
  'src/users.ts': USERS,
  'src/crlf.ts': 'export const first = 1;\r\nexport const second = 2;\r\n',
  'src/a_b/inside.ts': 'export const inside = 1;\n',
  'src/axb/outside.ts': 'export const outside = 1;\n',
  'tools/names.py': 'def my_func():\n    pass\n\n\ndef myXfunc():\n    pass\n',
  'config/settings.ts': `export const settings = {\n  apiToken: '${TOKEN}',\n};\n`,
  'docs/notes.txt': `${NOTES}\n`,
  'README.md': '# Sample\n\nA sample repository.\n',
  'Zebra.md': '# Zebra\n',
  'apple.md': '# Apple\n',
  '.env': 'API_KEY=hunter2-never-store-this\n',
  'node_modules/dep/index.js': 'module.exports = function dep() {};\n',
};

let ctx: TestContext;
let github: FakeGithub;
let tempRoot: string;
let orchestrator: IndexOrchestrator;
let agent: Agent;
const logLines: string[] = [];

let installation: FakeInstallation;
let repo: FakeRepository;
let otherRepo: FakeRepository;

beforeAll(async () => {
  const logger = createLogger(
    { NODE_ENV: 'test', LOG_LEVEL: 'debug' },
    'api',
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
  otherRepo = github.addRepository({ owner: 'octocat', name: 'other' });
  installation = github.install({ account: OCTOCAT, repositories: [repo, otherRepo] });

  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codeatlas-code-test-'));
  orchestrator = createTestOrchestrator(ctx, github, { tempRoot });
  ({ agent } = await signIn(ctx.app, github));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

afterAll(async () => {
  await ctx.close();
});

/** Connects a repository and indexes the given snapshot. Returns the repository's ID. */
async function connectAndIndex(
  target: FakeRepository = repo,
  files: Record<string, string | Buffer> = SNAPSHOT,
): Promise<string> {
  github.push(target, await archiveOf(files));
  const repository = await connectRepository(agent, {
    installationId: await installationIdFor(agent, installation),
    githubRepoId: target.id,
  });
  await orchestrator.run(repository.latestRun?.id ?? '', { finalAttempt: true });
  return repository.id;
}

function errorOf(response: request.Response) {
  return apiErrorSchema.parse(response.body).error;
}

function filesPath(repositoryId: string): string {
  return `${REPOSITORIES}/${repositoryId}/files`;
}

function symbolsPath(repositoryId: string): string {
  return `${REPOSITORIES}/${repositoryId}/symbols`;
}

async function tree(repositoryId: string, directory?: string): Promise<FileTree> {
  const response = await agent
    .get(filesPath(repositoryId))
    .query(directory === undefined ? {} : { path: directory });
  expect(response.status).toBe(200);
  return fileTreeResponseSchema.parse(response.body).data;
}

async function fileIdOf(repositoryId: string, filePath: string): Promise<string> {
  const file = await ctx.db.file.findUniqueOrThrow({
    where: { repositoryId_path: { repositoryId, path: filePath } },
  });
  return file.id;
}

async function search(
  repositoryId: string,
  query: Record<string, string | number>,
): Promise<SymbolMatch[]> {
  const response = await agent.get(symbolsPath(repositoryId)).query(query);
  expect(response.status).toBe(200);
  return symbolSearchResponseSchema.parse(response.body).data;
}

async function symbolIdOf(repositoryId: string, qualifiedName: string): Promise<string> {
  const symbol = await ctx.db.codeSymbol.findFirstOrThrow({
    where: { repositoryId, qualifiedName },
  });
  return symbol.id;
}

describe('GET /repositories/:repositoryId/files', () => {
  it('lists the root: directories first, then files, each in name order', async () => {
    const repositoryId = await connectAndIndex();

    const root = await tree(repositoryId);

    expect(root.path).toBe('');
    expect(
      root.entries.map((entry) =>
        entry.type === 'directory' ? `${entry.name}/ (${String(entry.fileCount)})` : entry.name,
      ),
    ).toEqual([
      'config/ (1)',
      'docs/ (1)',
      'node_modules/ (1)',
      'src/ (6)',
      'tools/ (1)',
      '.env',
      'apple.md',
      'README.md',
      'Zebra.md',
    ]);
  });

  it('describes each file, including the ones that were left out', async () => {
    const repositoryId = await connectAndIndex();

    const root = await tree(repositoryId);
    const files = new Map(
      root.entries
        .filter((entry): entry is FileEntry => entry.type === 'file')
        .map((entry) => [entry.name, entry]),
    );

    expect(files.get('README.md')).toMatchObject({
      id: await fileIdOf(repositoryId, 'README.md'),
      path: 'README.md',
      language: 'Markdown',
      lineCount: 3,
      parseStatus: 'fallback',
      skipReason: null,
    });
    expect(files.get('.env')).toMatchObject({
      path: '.env',
      parseStatus: 'skipped',
      skipReason: 'secret_file',
    });
  });

  it('lists one directory at a time', async () => {
    const repositoryId = await connectAndIndex();

    const source = await tree(repositoryId, 'src');

    expect(source.path).toBe('src');
    expect(source.entries.map((entry) => `${entry.type} ${entry.path}`)).toEqual([
      'directory src/a_b',
      'directory src/axb',
      'file src/crlf.ts',
      'file src/helper.ts',
      'file src/service.ts',
      'file src/users.ts',
    ]);
    expect((await tree(repositoryId, 'node_modules/dep')).entries).toMatchObject([
      { type: 'file', name: 'index.js', parseStatus: 'skipped', skipReason: 'excluded_directory' },
    ]);
  });

  it('ignores slashes around the path', async () => {
    const repositoryId = await connectAndIndex();

    expect(await tree(repositoryId, '/src/')).toEqual(await tree(repositoryId, 'src'));
    expect(await tree(repositoryId, '/')).toEqual(await tree(repositoryId));
  });

  it('takes the path literally, not as a pattern', async () => {
    const repositoryId = await connectAndIndex();

    expect((await tree(repositoryId, 'src/a_b')).entries.map((entry) => entry.path)).toEqual([
      'src/a_b/inside.ts',
    ]);
    for (const pattern of ['sr_', 'src/a%', '%']) {
      const response = await agent.get(filesPath(repositoryId)).query({ path: pattern });
      expect(response.status).toBe(404);
    }
  });

  it('answers 404 for a directory that does not exist, and for the path of a file', async () => {
    const repositoryId = await connectAndIndex();

    for (const missing of ['nowhere', 'src/nowhere', 'README.md', 'src/service.ts', 'sr']) {
      const response = await agent.get(filesPath(repositoryId)).query({ path: missing });
      expect(response.status).toBe(404);
      expect(errorOf(response)).toMatchObject({
        code: 'NOT_FOUND',
        message: 'Directory not found',
      });
    }
  });

  it('shows an empty root before anything was indexed', async () => {
    github.push(repo, await archiveOf(SNAPSHOT));
    const repository = await connectRepository(agent, {
      installationId: await installationIdFor(agent, installation),
      githubRepoId: repo.id,
    });

    expect(await tree(repository.id)).toEqual({ path: '', entries: [] });
  });

  it('rejects unknown query parameters and an overlong path', async () => {
    const repositoryId = await connectAndIndex();

    const unknown = await agent.get(filesPath(repositoryId)).query({ depth: 2 });
    expect(unknown.status).toBe(400);
    expect(errorOf(unknown).code).toBe('VALIDATION_ERROR');

    const long = await agent.get(filesPath(repositoryId)).query({ path: 'a'.repeat(1025) });
    expect(long.status).toBe(400);
  });

  it('rejects a path that climbs out of a directory or carries a null byte', async () => {
    const repositoryId = await connectAndIndex();

    for (const path of ['..', '../src', 'src/..', 'src/../src', 'src' + String.fromCharCode(0)]) {
      const response = await agent.get(filesPath(repositoryId)).query({ path });
      expect(response.status).toBe(400);
      expect(errorOf(response).code).toBe('VALIDATION_ERROR');
    }
    // Two dots inside a name are just a name.
    const dotted = await agent.get(filesPath(repositoryId)).query({ path: 'src..old' });
    expect(dotted.status).toBe(404);
  });
});

describe('GET /repositories/:repositoryId/files/:fileId', () => {
  it('returns the file with its symbol outline and chunk ranges', async () => {
    const repositoryId = await connectAndIndex();
    const fileId = await fileIdOf(repositoryId, 'src/service.ts');

    const response = await agent.get(`${filesPath(repositoryId)}/${fileId}`);

    expect(response.status).toBe(200);
    const file = fileDetailResponseSchema.parse(response.body).data;
    expect(file).toMatchObject({
      id: fileId,
      name: 'service.ts',
      path: 'src/service.ts',
      language: 'TypeScript',
      lineCount: 14,
      parseStatus: 'parsed',
      skipReason: null,
    });
    expect(
      file.symbols.map((symbol) => [symbol.kind, symbol.qualifiedName, symbol.startLine]),
    ).toEqual([
      ['class', 'Greeter', 4],
      ['method', 'Greeter.constructor', 5],
      ['method', 'Greeter.greet', 7],
      ['function', 'make', 12],
    ]);
    const greeter = file.symbols[0];
    expect(greeter).toMatchObject({
      signature: 'class Greeter',
      isExported: true,
      parentSymbolId: null,
    });
    expect(file.symbols[2]?.parentSymbolId).toBe(greeter?.id);
    expect(
      file.chunks.map((chunk) => [chunk.chunkType, chunk.startLine, chunk.endLine, chunk.symbolId]),
    ).toEqual([
      ['module_preamble', 1, 2, null],
      ['class', 3, 11, greeter?.id],
      ['function', 12, 14, file.symbols[3]?.id],
    ]);
    // Ranges only: the text is served by the content endpoint.
    expect(response.text).not.toContain('return helper');
  });

  it('returns a left-out file without symbols or chunks', async () => {
    const repositoryId = await connectAndIndex();

    const response = await agent.get(
      `${filesPath(repositoryId)}/${await fileIdOf(repositoryId, '.env')}`,
    );

    expect(fileDetailResponseSchema.parse(response.body).data).toMatchObject({
      name: '.env',
      parseStatus: 'skipped',
      skipReason: 'secret_file',
      symbols: [],
      chunks: [],
    });
  });

  it('answers 404 for an unknown file and for a file of another repository', async () => {
    const repositoryId = await connectAndIndex();
    const otherId = await connectAndIndex(otherRepo, { 'other.ts': 'export const other = 1;\n' });
    const foreign = await fileIdOf(otherId, 'other.ts');

    for (const fileId of [UNKNOWN_ID, foreign]) {
      for (const suffix of ['', '/content']) {
        const response = await agent.get(`${filesPath(repositoryId)}/${fileId}${suffix}`);
        expect(response.status).toBe(404);
        expect(errorOf(response)).toMatchObject({ code: 'NOT_FOUND', message: 'File not found' });
      }
    }
    // Through its own repository the same file is there.
    expect((await agent.get(`${filesPath(otherId)}/${foreign}`)).status).toBe(200);
  });

  it('rejects a file ID that is not a UUID', async () => {
    const repositoryId = await connectAndIndex();

    for (const suffix of ['', '/content']) {
      const response = await agent.get(`${filesPath(repositoryId)}/not-a-uuid${suffix}`);
      expect(response.status).toBe(400);
      expect(errorOf(response).code).toBe('VALIDATION_ERROR');
    }
  });
});

describe('GET /repositories/:repositoryId/files/:fileId/content', () => {
  async function contentOf(repositoryId: string, filePath: string) {
    const response = await agent.get(
      `${filesPath(repositoryId)}/${await fileIdOf(repositoryId, filePath)}/content`,
    );
    expect(response.status).toBe(200);
    return fileContentResponseSchema.parse(response.body).data;
  }

  it('puts a parsed file back together exactly', async () => {
    const repositoryId = await connectAndIndex();

    expect(await contentOf(repositoryId, 'src/service.ts')).toEqual({
      fileId: await fileIdOf(repositoryId, 'src/service.ts'),
      path: 'src/service.ts',
      language: 'TypeScript',
      lineCount: 14,
      content: SERVICE.trimEnd(),
    });
  });

  it('puts a file cut into overlapping windows back together exactly', async () => {
    const repositoryId = await connectAndIndex();
    const fileId = await fileIdOf(repositoryId, 'docs/notes.txt');
    expect(await ctx.db.codeChunk.count({ where: { fileId } })).toBe(3);

    const notes = await contentOf(repositoryId, 'docs/notes.txt');

    expect(notes.lineCount).toBe(150);
    expect(notes.content).toBe(NOTES);
  });

  it('serves Markdown and files with Windows line endings', async () => {
    const repositoryId = await connectAndIndex();

    expect((await contentOf(repositoryId, 'README.md')).content).toBe(
      '# Sample\n\nA sample repository.',
    );
    expect((await contentOf(repositoryId, 'src/crlf.ts')).content).toBe(
      'export const first = 1;\nexport const second = 2;',
    );
  });

  it('never returns a secret that was found in the file', async () => {
    const repositoryId = await connectAndIndex();

    const response = await agent.get(
      `${filesPath(repositoryId)}/${await fileIdOf(repositoryId, 'config/settings.ts')}/content`,
    );

    expect(response.text).not.toContain(TOKEN);
    expect(fileContentResponseSchema.parse(response.body).data.content).toBe(
      "export const settings = {\n  apiToken: '[REDACTED]',\n};",
    );
  });

  it('answers 422 for a file whose content was not indexed', async () => {
    const repositoryId = await connectAndIndex();

    for (const filePath of ['.env', 'node_modules/dep/index.js']) {
      const response = await agent.get(
        `${filesPath(repositoryId)}/${await fileIdOf(repositoryId, filePath)}/content`,
      );
      expect(response.status).toBe(422);
      expect(errorOf(response)).toMatchObject({
        code: 'UNSUPPORTED',
        message: 'This file is listed but its content is not indexed.',
      });
      expect(response.text).not.toContain('hunter2');
    }
  });

  it('answers 422 for a file that is still waiting to be parsed', async () => {
    const repositoryId = await connectAndIndex();
    const fileId = await fileIdOf(repositoryId, 'src/helper.ts');
    await ctx.db.file.update({ where: { id: fileId }, data: { parseStatus: 'pending' } });

    const response = await agent.get(`${filesPath(repositoryId)}/${fileId}/content`);

    expect(response.status).toBe(422);
    expect(errorOf(response).code).toBe('UNSUPPORTED');
  });

  it('returns an empty file as empty', async () => {
    const repositoryId = await connectAndIndex(repo, { 'empty.ts': '', 'kept.ts': 'let a;\n' });

    expect(await contentOf(repositoryId, 'empty.ts')).toMatchObject({ lineCount: 0, content: '' });
  });
});

describe('GET /repositories/:repositoryId/symbols', () => {
  it('puts exact matches first, then names that start with the text, then the rest', async () => {
    const repositoryId = await connectAndIndex();

    const matches = await search(repositoryId, { q: 'user' });

    expect(matches.map((match) => match.name)).toEqual([
      'User',
      'user',
      'userName',
      'UserOptions',
      'getUser',
      'superuser',
    ]);
    expect(matches[0]).toMatchObject({
      kind: 'class',
      qualifiedName: 'User',
      isExported: true,
      startLine: 1,
      file: {
        id: await fileIdOf(repositoryId, 'src/users.ts'),
        path: 'src/users.ts',
        language: 'TypeScript',
      },
    });
  });

  it('ignores case and surrounding spaces', async () => {
    const repositoryId = await connectAndIndex();

    expect((await search(repositoryId, { q: '  GREETER ' })).map((match) => match.name)).toEqual([
      'Greeter',
    ]);
  });

  it('filters by kind', async () => {
    const repositoryId = await connectAndIndex();

    const matches = await search(repositoryId, { q: 'user', kind: 'function' });

    expect(matches.map((match) => match.name)).toEqual(['user', 'getUser', 'superuser']);
    expect((await search(repositoryId, { q: 'gree', kind: 'method' }))[0]).toMatchObject({
      qualifiedName: 'Greeter.greet',
    });
  });

  it('keeps the best matches when the limit cuts the list', async () => {
    const repositoryId = await connectAndIndex();

    const matches = await search(repositoryId, { q: 'user', limit: 3 });

    expect(matches.map((match) => match.name)).toEqual(['User', 'user', 'userName']);
  });

  it('takes the text literally, not as a pattern', async () => {
    const repositoryId = await connectAndIndex();

    expect((await search(repositoryId, { q: 'my_func' })).map((match) => match.name)).toEqual([
      'my_func',
    ]);
    expect((await search(repositoryId, { q: 'y_f' })).map((match) => match.name)).toEqual([
      'my_func',
    ]);
    expect(await search(repositoryId, { q: '%' })).toEqual([]);
    expect(await search(repositoryId, { q: '_' })).toMatchObject([{ name: 'my_func' }]);
  });

  it('returns nothing when nothing matches', async () => {
    const repositoryId = await connectAndIndex();

    expect(await search(repositoryId, { q: 'no-such-symbol' })).toEqual([]);
  });

  it('searches only the repository in the path', async () => {
    const repositoryId = await connectAndIndex();
    const otherId = await connectAndIndex(otherRepo, {
      'other.ts': 'export function userOfOther() {}\n',
    });

    expect((await search(repositoryId, { q: 'userOfOther' })).length).toBe(0);
    expect((await search(otherId, { q: 'user' })).map((match) => match.name)).toEqual([
      'userOfOther',
    ]);
  });

  it('validates the query', async () => {
    const repositoryId = await connectAndIndex();

    const invalid: Record<string, string | number>[] = [
      {},
      { q: '' },
      { q: '   ' },
      { q: 'a'.repeat(101) },
      { q: 'user', kind: 'gadget' },
      { q: 'user', limit: 0 },
      { q: 'user', limit: 101 },
      { q: 'user', offset: 5 },
      { q: 'us' + String.fromCharCode(0) + 'er' },
    ];
    for (const query of invalid) {
      const response = await agent.get(symbolsPath(repositoryId)).query(query);
      expect(response.status).toBe(400);
      expect(errorOf(response).code).toBe('VALIDATION_ERROR');
    }
  });

  it('does not write what was searched for to the log', async () => {
    const repositoryId = await connectAndIndex();
    logLines.length = 0;

    await search(repositoryId, { q: 'Greeter' });

    expect(logLines.join('')).toContain('/symbols');
    expect(logLines.join('')).not.toContain('Greeter');
  });
});

describe('GET /repositories/:repositoryId/symbols/:symbolId', () => {
  it('returns a class with its documentation, file and members', async () => {
    const repositoryId = await connectAndIndex();
    const symbolId = await symbolIdOf(repositoryId, 'Greeter');

    const response = await agent.get(`${symbolsPath(repositoryId)}/${symbolId}`);

    expect(response.status).toBe(200);
    const symbol = symbolDetailResponseSchema.parse(response.body).data;
    expect(symbol).toMatchObject({
      id: symbolId,
      name: 'Greeter',
      kind: 'class',
      signature: 'class Greeter',
      docstring: 'Greets people.',
      startLine: 4,
      endLine: 10,
      parent: null,
      file: { path: 'src/service.ts', language: 'TypeScript' },
    });
    expect(symbol.children.map((child) => child.qualifiedName)).toEqual([
      'Greeter.constructor',
      'Greeter.greet',
    ]);
  });

  it('returns a method with the class it belongs to', async () => {
    const repositoryId = await connectAndIndex();

    const response = await agent.get(
      `${symbolsPath(repositoryId)}/${await symbolIdOf(repositoryId, 'Greeter.greet')}`,
    );

    const symbol = symbolDetailResponseSchema.parse(response.body).data;
    expect(symbol).toMatchObject({
      kind: 'method',
      signature: 'greet(): string',
      docstring: null,
      parent: { name: 'Greeter', kind: 'class' },
      children: [],
    });
    expect(symbol.parentSymbolId).toBe(symbol.parent?.id);
  });

  it('answers 404 for an unknown symbol and for a symbol of another repository', async () => {
    const repositoryId = await connectAndIndex();
    const otherId = await connectAndIndex(otherRepo, { 'other.ts': 'export const other = 1;\n' });
    const foreign = await symbolIdOf(otherId, 'other');

    for (const symbolId of [UNKNOWN_ID, foreign]) {
      const response = await agent.get(`${symbolsPath(repositoryId)}/${symbolId}`);
      expect(response.status).toBe(404);
      expect(errorOf(response)).toMatchObject({ code: 'NOT_FOUND', message: 'Symbol not found' });
    }
    expect((await agent.get(`${symbolsPath(otherId)}/${foreign}`)).status).toBe(200);
  });

  it('rejects a symbol ID that is not a UUID', async () => {
    const repositoryId = await connectAndIndex();

    const response = await agent.get(`${symbolsPath(repositoryId)}/not-a-uuid`);

    expect(response.status).toBe(400);
    expect(errorOf(response).code).toBe('VALIDATION_ERROR');
  });
});

describe('access', () => {
  async function everyRoute(repositoryId: string): Promise<string[]> {
    const fileId = await fileIdOf(repositoryId, 'src/service.ts');
    const symbolId = await symbolIdOf(repositoryId, 'Greeter');
    return [
      filesPath(repositoryId),
      `${filesPath(repositoryId)}?path=src`,
      `${filesPath(repositoryId)}/${fileId}`,
      `${filesPath(repositoryId)}/${fileId}/content`,
      `${symbolsPath(repositoryId)}?q=greet`,
      `${symbolsPath(repositoryId)}/${symbolId}`,
    ];
  }

  it('gives another user 404 on every route, exactly as for a repository that does not exist', async () => {
    const repositoryId = await connectAndIndex();
    const stranger = await signIn(ctx.app, github, { user: HUBOT });

    for (const route of await everyRoute(repositoryId)) {
      // The owner can read it; the stranger cannot tell that it exists.
      expect((await agent.get(route)).status).toBe(200);
      const response = await stranger.agent.get(route);
      expect(response.status).toBe(404);
      expect(errorOf(response)).toMatchObject({
        code: 'NOT_FOUND',
        message: 'Repository not found',
      });
      expect(response.text).not.toContain('Greeter');
    }

    const missing = await stranger.agent.get(filesPath(UNKNOWN_ID));
    expect(missing.status).toBe(404);
    expect(errorOf(missing).message).toBe('Repository not found');
  });

  it('does not let another user reach a file or symbol through a repository of their own', async () => {
    const repositoryId = await connectAndIndex();
    const fileId = await fileIdOf(repositoryId, 'src/service.ts');
    const symbolId = await symbolIdOf(repositoryId, 'Greeter');

    const hubotRepo = github.addRepository({ owner: 'hubot', name: 'mine' });
    const hubotInstallation = github.install({ account: HUBOT, repositories: [hubotRepo] });
    const stranger = await signIn(ctx.app, github, { user: HUBOT });
    github.push(hubotRepo, await archiveOf({ 'mine.ts': 'export const mine = 1;\n' }));
    const own = await connectRepository(stranger.agent, {
      installationId: await installationIdFor(stranger.agent, hubotInstallation),
      githubRepoId: hubotRepo.id,
    });
    await orchestrator.run(own.latestRun?.id ?? '', { finalAttempt: true });

    for (const route of [
      `${filesPath(own.id)}/${fileId}`,
      `${filesPath(own.id)}/${fileId}/content`,
      `${symbolsPath(own.id)}/${symbolId}`,
    ]) {
      expect((await stranger.agent.get(route)).status).toBe(404);
    }
    expect(
      symbolSearchResponseSchema.parse(
        (await stranger.agent.get(symbolsPath(own.id)).query({ q: 'Greeter' })).body,
      ).data,
    ).toEqual([]);
  });

  it('requires a session on every route', async () => {
    const repositoryId = await connectAndIndex();
    const anonymous = request(ctx.app);

    for (const route of await everyRoute(repositoryId)) {
      const response = await anonymous.get(route);
      expect(response.status).toBe(401);
      expect(errorOf(response).code).toBe('UNAUTHENTICATED');
    }
  });

  it('blocks every route once access to the repository was revoked', async () => {
    const repositoryId = await connectAndIndex();
    const routes = await everyRoute(repositoryId);
    await ctx.db.repository.update({
      where: { id: repositoryId },
      data: { status: 'access_revoked' },
    });

    for (const route of routes) {
      const response = await agent.get(route);
      expect(response.status).toBe(403);
      expect(errorOf(response).code).toBe('REPOSITORY_ACCESS_REVOKED');
      expect(response.text).not.toContain('Greeter');
    }
  });

  it('rejects a repository ID that is not a UUID', async () => {
    for (const route of [filesPath('not-a-uuid'), `${symbolsPath('not-a-uuid')}?q=a`]) {
      const response = await agent.get(route);
      expect(response.status).toBe(400);
    }
  });

  it('tells caches not to keep any of it', async () => {
    const repositoryId = await connectAndIndex();

    for (const route of await everyRoute(repositoryId)) {
      expect((await agent.get(route)).headers['cache-control']).toBe('no-store');
    }
  });
});
