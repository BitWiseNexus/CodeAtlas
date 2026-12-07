import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { apiErrorSchema, searchResponseSchema, type SearchResponse } from '@codeatlas/shared';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildArchive } from '../../../test/archives.js';
import {
  createFakeIndexQueue,
  createTestContext,
  CSRF_HEADERS,
  resetDatabase,
  resetRedis,
  type TestContext,
} from '../../../test/context.js';
import { createFakeAiProvider } from '../../../test/fakeAi.js';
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
  createTestAi,
  createTestOrchestrator,
  installationIdFor,
  REPOSITORIES,
  type Agent,
} from '../../../test/indexing.js';
import { signIn } from '../../../test/signIn.js';
import { createEmbedChunksProcessor } from '../../jobs/processors/embedChunks.js';
import { createLogger } from '../../lib/logger.js';

const SNAPSHOT: Record<string, string> = {
  'src/auth/session.ts': [
    '/** Keeps what is known about signed-in visitors. */',
    'export class SessionStore {',
    '  refreshToken(sessionId: string): string {',
    "    return 'renewed-' + sessionId;",
    '  }',
    '}',
    '',
    'export function revokeSession(sessionId: string): void {',
    '  console.log(sessionId);',
    '}',
    '',
  ].join('\n'),
  'src/billing/invoice.ts': [
    'export function calculateInvoiceTotal(prices: number[]): number {',
    '  return prices.reduce((sum, price) => sum + price, 0);',
    '}',
    '',
    'export function formatCurrency(amount: number): string {',
    '  return amount.toFixed(2);',
    '}',
    '',
  ].join('\n'),
  'tools/cleanup.py': [
    'def expire_old_sessions(store):',
    '    """Removes whatever went stale."""',
    '    return store.purge()',
    '',
    '',
    'class ReportWriter:',
    '    def write_report(self, rows):',
    '        return len(rows)',
    '',
  ].join('\n'),
  'README.md': '# Sample\n\nBilling and sign-in for a small shop.\n',
};

/** A second repository of the same user with the same names in it, under other paths. */
const OTHER_SNAPSHOT: Record<string, string> = {
  'lib/session.ts': [
    'export class SessionStore {',
    '  refreshToken(sessionId: string): string {',
    "    return 'renewed-' + sessionId;",
    '  }',
    '}',
    '',
    'export function calculateInvoiceTotal(prices: number[]): number {',
    '  return prices.reduce((sum, price) => sum + price, 0);',
    '}',
    '',
  ].join('\n'),
};

const provider = createFakeAiProvider();
const logLines: string[] = [];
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

let ctx: TestContext;
/** The same application without an AI key. */
let plain: TestContext;
let github: FakeGithub;
let tempRoot: string;
let agent: Agent;
let installation: FakeInstallation;
let repo: FakeRepository;
let otherRepo: FakeRepository;
let privateRepo: FakeRepository;

beforeAll(async () => {
  ctx = await createTestContext({
    fetch: (...args) => github.fetch(...args),
    logger,
    aiProvider: provider,
  });
  plain = await createTestContext({ fetch: (...args) => github.fetch(...args) });
});

beforeEach(async () => {
  await resetDatabase(ctx.db);
  await resetRedis(ctx.redis);
  logLines.length = 0;
  provider.reset();

  github = createFakeGithub();
  repo = github.addRepository({ owner: 'octocat', name: 'sample', private: false });
  otherRepo = github.addRepository({ owner: 'octocat', name: 'other', private: false });
  privateRepo = github.addRepository({ owner: 'octocat', name: 'secret', private: true });
  installation = github.install({
    account: OCTOCAT,
    repositories: [repo, otherRepo, privateRepo],
  });

  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codeatlas-search-test-'));
  ({ agent } = await signIn(ctx.app, github));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

afterAll(async () => {
  await ctx.close();
  await plain.close();
});

function errorOf(response: request.Response) {
  return apiErrorSchema.parse(response.body).error;
}

/**
 * Connects a repository, stores its index and, unless told otherwise, embeds it, the way
 * the worker does. Returns the repository's ID.
 */
async function index(
  options: {
    target?: FakeRepository;
    files?: Record<string, string>;
    acknowledged?: boolean;
    embed?: boolean;
  } = {},
): Promise<string> {
  const target = options.target ?? repo;
  const ai = createTestAi(ctx, provider);
  const queue = createFakeIndexQueue();
  const orchestrator = createTestOrchestrator(ctx, github, {
    tempRoot,
    embedding: {
      model: ai.embedding.model,
      dimensions: ai.embedding.dimensions,
      enqueue: (job) => queue.enqueue(job),
    },
  });

  github.push(
    target,
    await buildArchive(
      Object.entries(options.files ?? SNAPSHOT).map(([filePath, content]) => ({
        path: filePath,
        content,
      })),
    ),
  );
  const repository = await connectRepository(agent, {
    installationId: await installationIdFor(agent, installation),
    githubRepoId: target.id,
    ...(options.acknowledged === undefined
      ? {}
      : { aiProcessingAcknowledged: options.acknowledged }),
  });
  await orchestrator.run(repository.latestRun?.id ?? '', { finalAttempt: true });
  if (options.embed !== false) {
    for (const job of queue.jobs) {
      await createEmbedChunksProcessor({ db: ctx.db, logger: ctx.logger, ai }).process(job, {
        finalAttempt: true,
      });
    }
  }
  // What the tests count from here on is what searching costs.
  provider.reset();
  await forgetAiBudget();
  return repository.id;
}

async function forgetAiBudget(): Promise<void> {
  const keys = await ctx.redis.keys('ai:limit:*');
  if (keys.length > 0) {
    await ctx.redis.del(...keys);
  }
}

function searchPath(repositoryId: string): string {
  return `${REPOSITORIES}/${repositoryId}/search`;
}

function post(repositoryId: string, body: Record<string, unknown>, as: Agent = agent) {
  return as.post(searchPath(repositoryId)).set(CSRF_HEADERS).send(body);
}

/** A search that is expected to work; the answer is checked against the contract. */
async function search(
  repositoryId: string,
  body: Record<string, unknown>,
): Promise<SearchResponse> {
  const response = await post(repositoryId, body);
  if (response.status !== 200) {
    throw new Error(`Search failed (HTTP ${String(response.status)}): ${response.text}`);
  }
  return searchResponseSchema.parse(response.body);
}

/** `path#symbol` of each result, in order. */
function names(response: SearchResponse): string[] {
  return response.data.map((result) => `${result.path}#${result.symbol?.qualifiedName ?? '-'}`);
}

describe('POST /repositories/:repositoryId/search', () => {
  it('finds code by what a question means and by its words together', async () => {
    const repositoryId = await index();

    const response = await search(repositoryId, { query: 'sum of the prices on an invoice' });

    expect(response.meta).toEqual({
      mode: 'hybrid',
      semantic: 'used',
      embeddedChunks: response.meta.totalChunks,
      totalChunks: await ctx.db.codeChunk.count({ where: { repositoryId } }),
    });
    const [first] = response.data;
    expect(first).toMatchObject({
      path: 'src/billing/invoice.ts',
      language: 'TypeScript',
      startLine: 1,
      symbol: { qualifiedName: 'calculateInvoiceTotal', kind: 'function' },
      snippetStartLine: 1,
    });
    expect(first?.matchedBy).toEqual(expect.arrayContaining(['vector', 'lexical']));
    expect(first?.snippet).toContain('prices.reduce((sum, price) => sum + price, 0)');
    expect(first?.score).toBeGreaterThan(response.data[1]?.score ?? 0);
    // Scores only ever go down the list.
    const scores = response.data.map((result) => result.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
  });

  it('answers with the file and symbol a result card links to', async () => {
    const repositoryId = await index();

    const { data } = await search(repositoryId, { query: 'SessionStore' });

    const file = await ctx.db.file.findUniqueOrThrow({
      where: { repositoryId_path: { repositoryId, path: 'src/auth/session.ts' } },
    });
    const symbol = await ctx.db.codeSymbol.findFirstOrThrow({
      where: { repositoryId, qualifiedName: 'SessionStore' },
    });
    expect(data[0]).toMatchObject({
      fileId: file.id,
      path: 'src/auth/session.ts',
      symbol: { id: symbol.id, qualifiedName: 'SessionStore', kind: 'class' },
      startLine: 1,
      endLine: 7,
    });
    expect(data[0]?.matchedBy).toContain('symbol');
  });

  describe('by meaning only', () => {
    it('ranks by nearness of the vectors and says so', async () => {
      const repositoryId = await index();

      const response = await search(repositoryId, {
        query: 'sum of the prices on an invoice',
        mode: 'semantic',
      });

      expect(response.meta).toMatchObject({ mode: 'semantic', semantic: 'used' });
      expect(names(response)[0]).toBe('src/billing/invoice.ts#calculateInvoiceTotal');
      expect(response.data.every((result) => result.matchedBy.join() === 'vector')).toBe(true);
    });

    it('sends the query marked as a search for code, and nothing else', async () => {
      const repositoryId = await index();

      await search(repositoryId, { query: 'where are sessions renewed', mode: 'semantic' });

      expect(provider.embedCalls).toEqual([
        {
          model: 'gemini-embedding-2',
          texts: ['task: code retrieval | query: where are sessions renewed'],
          dimensions: 768,
        },
      ]);
    });
  });

  describe('by words only', () => {
    it('never calls the AI service', async () => {
      const repositoryId = await index();

      const response = await search(repositoryId, { query: 'invoice total', mode: 'lexical' });

      expect(response.meta).toMatchObject({ mode: 'lexical', semantic: 'not_requested' });
      expect(names(response)[0]).toBe('src/billing/invoice.ts#calculateInvoiceTotal');
      expect(response.data.every((result) => !result.matchedBy.includes('vector'))).toBe(true);
      expect(provider.embedCalls).toEqual([]);
    });

    it('matches a name however its words are joined', async () => {
      const repositoryId = await index();

      // camelCase in the query, snake_case in the code.
      const snake = await search(repositoryId, { query: 'expireOldSessions', mode: 'lexical' });
      expect(names(snake)[0]).toBe('tools/cleanup.py#expire_old_sessions');

      // Separate words in the query, camelCase in the code.
      const camel = await search(repositoryId, { query: 'refresh token', mode: 'lexical' });
      expect(names(camel)[0]).toBe('src/auth/session.ts#SessionStore');
      expect(camel.data[0]?.snippet).toContain('refreshToken(sessionId: string)');

      // snake_case in the query, camelCase in the code.
      const reverse = await search(repositoryId, {
        query: 'calculate_invoice_total',
        mode: 'lexical',
      });
      expect(names(reverse)[0]).toBe('src/billing/invoice.ts#calculateInvoiceTotal');
    });

    it('finds a file by the words of its path', async () => {
      const repositoryId = await index();

      const response = await search(repositoryId, { query: 'cleanup', mode: 'lexical' });

      expect(response.data.length).toBeGreaterThan(0);
      expect(response.data.every((result) => result.path === 'tools/cleanup.py')).toBe(true);
    });

    it('finds a method by its name in the chunk of its class', async () => {
      const repositoryId = await index();

      const response = await search(repositoryId, { query: 'write_report', mode: 'lexical' });

      expect(response.data[0]).toMatchObject({
        path: 'tools/cleanup.py',
        symbol: { qualifiedName: 'ReportWriter' },
      });
      expect(response.data[0]?.matchedBy).toEqual(expect.arrayContaining(['lexical', 'symbol']));
    });

    it('forgives a typo in a name', async () => {
      const repositoryId = await index();

      const response = await search(repositoryId, { query: 'formatCurency', mode: 'lexical' });

      expect(names(response)[0]).toBe('src/billing/invoice.ts#formatCurrency');
      expect(response.data[0]?.matchedBy).toContain('symbol');
    });

    it('answers with nothing when nothing matches', async () => {
      const repositoryId = await index();

      const response = await search(repositoryId, { query: 'zeppelin', mode: 'lexical' });

      expect(response.data).toEqual([]);
    });

    it('takes any text as words, never as query syntax or SQL', async () => {
      const repositoryId = await index();

      for (const query of [
        '"unterminated -invoice',
        '& | ! ( ) :* <->',
        "'; DROP TABLE code_chunks; --",
        'invoice OR -total "',
        '% _ \\',
        '!!!',
      ]) {
        const response = await post(repositoryId, { query, mode: 'lexical' });
        expect(response.status).toBe(200);
      }
      expect(await ctx.db.codeChunk.count({ where: { repositoryId } })).toBeGreaterThan(0);
    });
  });

  describe('scope', () => {
    it('never returns a chunk of another repository, by any way of searching', async () => {
      const repositoryId = await index();
      const otherId = await index({ target: otherRepo, files: OTHER_SNAPSHOT });
      const own = new Set(
        (await ctx.db.file.findMany({ where: { repositoryId } })).map((file) => file.id),
      );

      for (const mode of ['hybrid', 'semantic', 'lexical']) {
        for (const query of ['SessionStore refreshToken', 'calculateInvoiceTotal prices sum']) {
          const response = await search(repositoryId, { query, mode, limit: 50 });
          expect(response.data.length).toBeGreaterThan(0);
          for (const result of response.data) {
            expect(own.has(result.fileId)).toBe(true);
            expect(result.path).not.toBe('lib/session.ts');
          }
        }
      }

      // And the other way round.
      const other = await search(otherId, { query: 'SessionStore refreshToken', limit: 50 });
      expect(other.data.length).toBeGreaterThan(0);
      expect(other.data.every((result) => result.path === 'lib/session.ts')).toBe(true);
      expect(other.meta.totalChunks).toBe(
        await ctx.db.codeChunk.count({ where: { repositoryId: otherId } }),
      );
    });

    it('keeps to a directory', async () => {
      const repositoryId = await index();

      for (const mode of ['hybrid', 'semantic', 'lexical']) {
        const response = await search(repositoryId, {
          query: 'sessions sessionId',
          mode,
          limit: 50,
          filters: { pathPrefix: 'src/auth' },
        });
        expect(response.data.length).toBeGreaterThan(0);
        expect(response.data.every((result) => result.path === 'src/auth/session.ts')).toBe(true);
      }
    });

    it('reads a directory as a name, not as a pattern or a beginning of one', async () => {
      const repositoryId = await index();
      const query = { query: 'sessions sessionId invoice', limit: 50 };

      // `src/au` is not a directory, and `%` and `_` stand for nothing.
      for (const pathPrefix of ['src/au', 'src/%', 's_c']) {
        const response = await search(repositoryId, { ...query, filters: { pathPrefix } });
        expect(response.data).toEqual([]);
      }
      // A file's own path is a scope too.
      const file = await search(repositoryId, {
        ...query,
        filters: { pathPrefix: 'tools/cleanup.py' },
      });
      expect(file.data.length).toBeGreaterThan(0);
      expect(file.data.every((result) => result.path === 'tools/cleanup.py')).toBe(true);
    });

    it('keeps to languages', async () => {
      const repositoryId = await index();

      for (const mode of ['hybrid', 'semantic', 'lexical']) {
        const response = await search(repositoryId, {
          query: 'sessions sessionId',
          mode,
          limit: 50,
          // Compared without regard to case.
          filters: { languages: ['python'] },
        });
        expect(response.data.length).toBeGreaterThan(0);
        expect(response.data.every((result) => result.language === 'Python')).toBe(true);
      }
    });

    it('keeps to kinds of symbols', async () => {
      const repositoryId = await index();

      for (const mode of ['hybrid', 'semantic', 'lexical']) {
        const response = await search(repositoryId, {
          query: 'sessions sessionId report',
          mode,
          limit: 50,
          filters: { kinds: ['class'] },
        });
        expect(names(response).sort()).toEqual([
          'src/auth/session.ts#SessionStore',
          'tools/cleanup.py#ReportWriter',
        ]);
      }
    });

    it('returns no more results than asked for, ten unless told otherwise', async () => {
      const files: Record<string, string> = {};
      for (let unit = 0; unit < 14; unit += 1) {
        files[`src/unit${String(unit)}.ts`] =
          `export function widget${String(unit)}(): string {\n  return 'widget';\n}\n`;
      }
      const repositoryId = await index({ files });

      expect((await search(repositoryId, { query: 'widget' })).data).toHaveLength(10);
      expect((await search(repositoryId, { query: 'widget', limit: 3 })).data).toHaveLength(3);
      expect((await search(repositoryId, { query: 'widget', limit: 50 })).data).toHaveLength(14);
    });
  });

  describe('when searching by meaning is not possible', () => {
    it('still searches by words on a server without an AI key, and says why', async () => {
      const repositoryId = await index();
      const { agent: visitor } = await signIn(plain.app, github);

      const response = await post(repositoryId, { query: 'invoice total' }, visitor);

      expect(response.status).toBe(200);
      const body = searchResponseSchema.parse(response.body);
      expect(body.meta).toMatchObject({ semantic: 'not_configured', embeddedChunks: 0 });
      expect(names(body)[0]).toBe('src/billing/invoice.ts#calculateInvoiceTotal');

      const semantic = await post(repositoryId, { query: 'invoice', mode: 'semantic' }, visitor);
      expect(semantic.status).toBe(503);
      expect(errorOf(semantic).code).toBe('AI_UNAVAILABLE');
    });

    it('does not send a query about a private repository whose owner has not agreed', async () => {
      const repositoryId = await index({ target: privateRepo });

      const response = await search(repositoryId, { query: 'invoice total' });

      expect(response.meta).toMatchObject({ semantic: 'ack_required', embeddedChunks: 0 });
      expect(names(response)[0]).toBe('src/billing/invoice.ts#calculateInvoiceTotal');
      expect(provider.embedCalls).toEqual([]);

      const semantic = await post(repositoryId, { query: 'invoice', mode: 'semantic' });
      expect(semantic.status).toBe(403);
      expect(errorOf(semantic).code).toBe('AI_ACK_REQUIRED');
      expect(provider.embedCalls).toEqual([]);
    });

    it('stops using the vectors of a private repository once the agreement is withdrawn', async () => {
      const repositoryId = await index({ target: privateRepo, acknowledged: true });
      expect((await search(repositoryId, { query: 'invoice total' })).meta.semantic).toBe('used');
      provider.reset();

      await agent
        .patch(`${REPOSITORIES}/${repositoryId}`)
        .set(CSRF_HEADERS)
        .send({ aiProcessingAcknowledged: false });
      const response = await search(repositoryId, { query: 'another invoice question' });

      expect(response.meta).toMatchObject({ semantic: 'ack_required', embeddedChunks: 0 });
      expect(provider.embedCalls).toEqual([]);
    });

    it('says so when nothing has been embedded yet', async () => {
      const repositoryId = await index({ embed: false });

      const response = await search(repositoryId, { query: 'invoice total' });

      expect(response.meta).toMatchObject({ semantic: 'no_embeddings', embeddedChunks: 0 });
      expect(response.data.length).toBeGreaterThan(0);
      // Nothing to compare a query with, so none is sent.
      expect(provider.embedCalls).toEqual([]);

      const semantic = await post(repositoryId, { query: 'invoice', mode: 'semantic' });
      expect(semantic.status).toBe(409);
      expect(errorOf(semantic).code).toBe('REPOSITORY_NOT_READY');
    });

    it('says so while only a part is embedded, and uses that part', async () => {
      const repositoryId = await index();
      const total = await ctx.db.codeChunk.count({ where: { repositoryId } });
      await ctx.db.$executeRaw`
        UPDATE code_chunks SET embedding = NULL, embedding_model = NULL
        WHERE repository_id = ${repositoryId}::uuid AND content LIKE '%formatCurrency%'`;

      const response = await search(repositoryId, {
        query: 'sum of the prices on an invoice',
        mode: 'semantic',
        limit: 50,
      });

      expect(response.meta).toEqual({
        mode: 'semantic',
        semantic: 'partial',
        embeddedChunks: total - 1,
        totalChunks: total,
      });
      expect(response.data).toHaveLength(total - 1);
      expect(names(response)).not.toContain('src/billing/invoice.ts#formatCurrency');
    });

    it('falls back to words when the quota is used up, and says when it is back', async () => {
      const repositoryId = await index();
      provider.fail('rate_limited', { retryAfterMs: 120_000 });
      const before = Date.now();

      const response = await search(repositoryId, { query: 'invoice total' });

      expect(response.meta.semantic).toBe('quota_exhausted');
      expect(names(response)[0]).toBe('src/billing/invoice.ts#calculateInvoiceTotal');
      expect(response.data.every((result) => !result.matchedBy.includes('vector'))).toBe(true);

      const semantic = await post(repositoryId, { query: 'another question', mode: 'semantic' });
      expect(semantic.status).toBe(429);
      const error = errorOf(semantic);
      expect(error.code).toBe('AI_QUOTA_EXHAUSTED');
      const { resetsAt } = error.details as { resetsAt: string };
      expect(Date.parse(resetsAt)).toBeGreaterThanOrEqual(before + 120_000);
      // The service was asked once; after its refusal nobody asks until the pause is over.
      expect(provider.embedCalls).toHaveLength(1);
    });

    it('falls back to words when the AI service fails', async () => {
      const repositoryId = await index();
      provider.fail('denied', { times: Infinity });

      const response = await search(repositoryId, { query: 'invoice total' });

      expect(response.meta.semantic).toBe('unavailable');
      expect(names(response)[0]).toBe('src/billing/invoice.ts#calculateInvoiceTotal');

      const semantic = await post(repositoryId, { query: 'invoice total', mode: 'semantic' });
      expect(semantic.status).toBe(502);
      expect(errorOf(semantic).code).toBe('AI_UNAVAILABLE');
    });

    it('refuses to search a repository that was never indexed', async () => {
      github.push(repo, await buildArchive([{ path: 'a.ts', content: 'export const a = 1;\n' }]));
      const repository = await connectRepository(agent, {
        installationId: await installationIdFor(agent, installation),
        githubRepoId: repo.id,
      });

      for (const mode of ['hybrid', 'semantic', 'lexical']) {
        const response = await post(repository.id, { query: 'anything', mode });
        expect(response.status).toBe(409);
        expect(errorOf(response).code).toBe('REPOSITORY_NOT_READY');
      }
    });
  });

  describe('what a search costs', () => {
    it('embeds a query once, however often and with whatever filters it is asked', async () => {
      const repositoryId = await index();

      await search(repositoryId, { query: 'where are sessions renewed' });
      await search(repositoryId, { query: 'where are sessions renewed', mode: 'semantic' });
      await search(repositoryId, {
        query: 'where are sessions renewed',
        filters: { languages: ['python'] },
      });
      expect(provider.embedCalls).toHaveLength(1);

      await search(repositoryId, { query: 'where are invoices added up' });
      expect(provider.embedCalls).toHaveLength(2);

      // What is kept is named by a digest: the query itself is in no key.
      const keys = await ctx.redis.keys('search:query-vector:*');
      expect(keys).toHaveLength(2);
      expect(keys.join(' ')).not.toMatch(/sessions|invoices/);
    });

    it('records the call for the user and the repository', async () => {
      const repositoryId = await index();
      await ctx.db.aiUsage.deleteMany();
      const repository = await ctx.db.repository.findUniqueOrThrow({ where: { id: repositoryId } });

      await search(repositoryId, { query: 'where are sessions renewed' });

      expect(await ctx.db.aiUsage.findMany()).toMatchObject([
        {
          feature: 'search',
          model: 'gemini-embedding-2',
          userId: repository.userId,
          repositoryId,
          success: true,
        },
      ]);
    });

    it('allows thirty searches a minute for a user', async () => {
      const repositoryId = await index();

      for (let attempt = 0; attempt < 30; attempt += 1) {
        expect((await post(repositoryId, { query: 'invoice', mode: 'lexical' })).status).toBe(200);
      }
      const limited = await post(repositoryId, { query: 'invoice', mode: 'lexical' });

      expect(limited.status).toBe(429);
      expect(errorOf(limited).code).toBe('RATE_LIMITED');
    });
  });

  describe('what is kept of a search', () => {
    it('writes neither the query nor the code it found to the log', async () => {
      const repositoryId = await index();
      logLines.length = 0;

      await search(repositoryId, { query: 'renewed sessionId quokka' });
      await post(repositoryId, { query: 'quokka\u0000', limit: 999 });
      provider.fail('denied');
      await search(repositoryId, { query: 'another quokka question' });

      const logged = logLines.join('');
      expect(logged).toContain('/search');
      expect(logged).not.toContain('quokka');
      expect(logged).not.toContain('renewed-');
    });

    it('tells caches to keep nothing', async () => {
      const repositoryId = await index();

      const response = await post(repositoryId, { query: 'invoice' });

      expect(response.headers['cache-control']).toBe('no-store');
    });
  });

  describe('input', () => {
    it('rejects what is not a search', async () => {
      const repositoryId = await index();

      for (const body of [
        {},
        { query: '' },
        { query: '   ' },
        { query: 'x'.repeat(501) },
        { query: 'null\u0000byte' },
        { query: 42 },
        { query: 'ok', limit: 0 },
        { query: 'ok', limit: 51 },
        { query: 'ok', limit: 2.5 },
        { query: 'ok', mode: 'fuzzy' },
        { query: 'ok', extra: true },
        { query: 'ok', filters: { pathPrefix: '../etc' } },
        { query: 'ok', filters: { kinds: ['gadget'] } },
        { query: 'ok', filters: { languages: 'python' } },
        { query: 'ok', filters: { repositoryId: 'someone-elses' } },
      ]) {
        const response = await post(repositoryId, body);
        expect(response.status, JSON.stringify(body)).toBe(400);
        expect(errorOf(response).code).toBe('VALIDATION_ERROR');
      }
      expect(provider.embedCalls).toEqual([]);
    });

    it('takes a query of the full length', async () => {
      const repositoryId = await index();

      const response = await post(repositoryId, { query: 'invoice '.repeat(62).trim() });

      expect(response.status).toBe(200);
    });

    it('requires the header that shows the request comes from the web app', async () => {
      const repositoryId = await index();

      const response = await agent.post(searchPath(repositoryId)).send({ query: 'invoice' });

      expect(response.status).toBe(403);
    });

    it('rejects a repository ID that is not a UUID', async () => {
      const response = await post('not-a-uuid', { query: 'invoice' });

      expect(response.status).toBe(400);
    });
  });

  describe('access', () => {
    it('gives another user 404, exactly as for a repository that does not exist', async () => {
      const repositoryId = await index();
      const stranger = await signIn(ctx.app, github, { user: HUBOT });

      for (const mode of ['hybrid', 'semantic', 'lexical']) {
        const response = await post(repositoryId, { query: 'SessionStore', mode }, stranger.agent);
        expect(response.status).toBe(404);
        expect(errorOf(response)).toMatchObject({
          code: 'NOT_FOUND',
          message: 'Repository not found',
        });
        expect(response.text).not.toContain('session.ts');
      }
      const missing = await post(
        '0193a5c2-7b1e-7c3a-9f00-00000000dead',
        { query: 'SessionStore' },
        stranger.agent,
      );
      expect(missing.status).toBe(404);
      expect(errorOf(missing).message).toBe('Repository not found');
      // Nothing was spent on a request that may not be made.
      expect(provider.embedCalls).toEqual([]);
    });

    it('does not let another user search a repository through one of their own', async () => {
      const repositoryId = await index();
      const hubotRepo = github.addRepository({ owner: 'hubot', name: 'mine' });
      const hubotInstallation = github.install({ account: HUBOT, repositories: [hubotRepo] });
      const stranger = await signIn(ctx.app, github, { user: HUBOT });
      github.push(
        hubotRepo,
        await buildArchive([{ path: 'mine.ts', content: 'export const mine = 1;\n' }]),
      );
      const own = await connectRepository(stranger.agent, {
        installationId: await installationIdFor(stranger.agent, hubotInstallation),
        githubRepoId: hubotRepo.id,
      });
      await createTestOrchestrator(ctx, github, { tempRoot }).run(own.latestRun?.id ?? '', {
        finalAttempt: true,
      });

      const response = await post(
        own.id,
        { query: 'SessionStore refreshToken calculateInvoiceTotal', limit: 50 },
        stranger.agent,
      );

      expect(response.status).toBe(200);
      const body = searchResponseSchema.parse(response.body);
      expect(body.data.every((result) => result.path === 'mine.ts')).toBe(true);
      expect(response.text).not.toContain('session.ts');
      expect(repositoryId).not.toBe(own.id);
    });

    it('requires a session', async () => {
      const repositoryId = await index();

      const response = await request(ctx.app)
        .post(searchPath(repositoryId))
        .set(CSRF_HEADERS)
        .send({ query: 'invoice' });

      expect(response.status).toBe(401);
      expect(errorOf(response).code).toBe('UNAUTHENTICATED');
    });

    it('is blocked once access to the repository was revoked', async () => {
      const repositoryId = await index();
      await ctx.db.repository.update({
        where: { id: repositoryId },
        data: { status: 'access_revoked' },
      });

      const response = await post(repositoryId, { query: 'SessionStore' });

      expect(response.status).toBe(403);
      expect(errorOf(response).code).toBe('REPOSITORY_ACCESS_REVOKED');
      expect(response.text).not.toContain('session.ts');
    });
  });
});
