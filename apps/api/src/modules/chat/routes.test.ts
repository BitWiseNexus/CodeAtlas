import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import {
  apiErrorSchema,
  chatDoneEventSchema,
  chatSessionDetailResponseSchema,
  chatSessionResponseSchema,
  chatSessionsResponseSchema,
  chatSourcesEventSchema,
  type ChatSession,
  type ChatSource,
} from '@codeatlas/shared';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { CONDENSE_SYSTEM_INSTRUCTION } from './prompts.js';

/**
 * A small repository with a graph: `routes.ts` creates a `SessionStore`, whose method
 * calls `sign` from another file.
 */
const SNAPSHOT: Record<string, string> = {
  'src/crypto/sign.ts': [
    'export function sign(value: string): string {',
    "  return 'signed:' + value;",
    '}',
    '',
  ].join('\n'),
  'src/auth/session.ts': [
    "import { sign } from '../crypto/sign';",
    '',
    '/** Keeps what is known about signed-in visitors. */',
    'export class SessionStore {',
    '  refreshToken(sessionId: string): string {',
    "    return sign('renewed-' + sessionId);",
    '  }',
    '}',
    '',
  ].join('\n'),
  'src/auth/routes.ts': [
    "import { SessionStore } from './session';",
    '',
    'export function handleRefresh(sessionId: string): string {',
    '  const store = new SessionStore();',
    '  return store.refreshToken(sessionId);',
    '}',
    '',
  ].join('\n'),
  'src/billing/invoice.ts': [
    'export function calculateInvoiceTotal(prices: number[]): number {',
    '  return prices.reduce((sum, price) => sum + price, 0);',
    '}',
    '',
  ].join('\n'),
  'README.md': '# Sample\n\nBilling and sign-in for a small shop.\n',
};

const QUESTION = 'How are sessions renewed?';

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
let sessionCookie: string;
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

  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codeatlas-chat-test-'));
  const signedIn = await signIn(ctx.app, github);
  agent = signedIn.agent;
  sessionCookie = `codeatlas_sid=${signedIn.sessionId}`;
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

afterAll(async () => {
  await ctx.close();
  await plain.close();
});

function errorOf(response: { body: unknown }) {
  return apiErrorSchema.parse(response.body).error;
}

/**
 * Connects a repository and, unless told otherwise, indexes and embeds it the way the
 * worker does. Returns its ID. What happened until then is forgotten by the fake service.
 */
async function index(
  options: {
    target?: FakeRepository;
    acknowledged?: boolean;
    run?: boolean;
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
      Object.entries(SNAPSHOT).map(([file, content]) => ({ path: file, content })),
    ),
  );
  const repository = await connectRepository(agent, {
    installationId: await installationIdFor(agent, installation),
    githubRepoId: target.id,
    ...(options.acknowledged === undefined
      ? {}
      : { aiProcessingAcknowledged: options.acknowledged }),
  });
  if (options.run !== false) {
    await orchestrator.run(repository.latestRun?.id ?? '', { finalAttempt: true });
    if (options.embed !== false) {
      for (const job of queue.jobs) {
        await createEmbedChunksProcessor({ db: ctx.db, logger: ctx.logger, ai }).process(job, {
          finalAttempt: true,
        });
      }
    }
  }
  provider.reset();
  const keys = await ctx.redis.keys('ai:limit:*');
  if (keys.length > 0) {
    await ctx.redis.del(...keys);
  }
  return repository.id;
}

function sessionsPath(repositoryId: string): string {
  return `${REPOSITORIES}/${repositoryId}/chat/sessions`;
}

function sessionPath(repositoryId: string, sessionId: string): string {
  return `${sessionsPath(repositoryId)}/${sessionId}`;
}

async function createSession(
  repositoryId: string,
  body: Record<string, unknown> = {},
): Promise<ChatSession> {
  const response = await agent.post(sessionsPath(repositoryId)).set(CSRF_HEADERS).send(body);
  if (response.status !== 201) {
    throw new Error(`Create failed (HTTP ${String(response.status)}): ${response.text}`);
  }
  return chatSessionResponseSchema.parse(response.body).data;
}

interface StreamEvent {
  event: string;
  data: unknown;
}

function parseEvents(text: string): StreamEvent[] {
  return text
    .split('\n\n')
    .filter((block) => block.trim() !== '')
    .map((block) => ({
      event: /^event: (.*)$/m.exec(block)?.[1] ?? '',
      data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? 'null') as unknown,
    }));
}

/** Asks a question; the answer is read whole, as text, whatever it is. */
async function ask(
  repositoryId: string,
  sessionId: string,
  body: Record<string, unknown>,
  as: Agent = agent,
) {
  const response = await as
    .post(`${sessionPath(repositoryId, sessionId)}/messages`)
    .set(CSRF_HEADERS)
    .send(body)
    .buffer(true)
    .parse((res, callback) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (piece: string) => {
        text += piece;
      });
      res.on('end', () => callback(null, text));
    });
  const isStream = String(response.headers['content-type']).startsWith('text/event-stream');
  const text = response.body as string;
  return {
    status: response.status,
    headers: response.headers,
    text,
    body: isStream ? text : (JSON.parse(text) as unknown),
    events: isStream ? parseEvents(text) : [],
  };
}

function sourcesOf(events: readonly StreamEvent[]): ChatSource[] {
  return chatSourcesEventSchema.parse(events.find((event) => event.event === 'sources')?.data);
}

async function storedMessages(sessionId: string) {
  return ctx.db.chatMessage.findMany({
    where: { sessionId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
}

describe('chat sessions', () => {
  it('creates, lists, shows, renames and deletes sessions', async () => {
    const repositoryId = await index({ embed: false });

    const first = await createSession(repositoryId);
    const second = await createSession(repositoryId, { scope: { pathPrefix: '/src/auth/' } });
    expect(first).toMatchObject({ repositoryId, title: 'New chat', scope: null });
    expect(second.scope).toEqual({ pathPrefix: 'src/auth' });

    const list = chatSessionsResponseSchema.parse(
      (await agent.get(sessionsPath(repositoryId))).body,
    );
    expect(list.data.map((session) => session.id)).toEqual([second.id, first.id]);
    expect(list.meta.nextCursor).toBeNull();

    const renamed = await agent
      .patch(sessionPath(repositoryId, first.id))
      .set(CSRF_HEADERS)
      .send({ title: '  Sessions and tokens  ' });
    expect(renamed.status).toBe(200);
    expect(chatSessionResponseSchema.parse(renamed.body).data.title).toBe('Sessions and tokens');

    const shown = await agent.get(sessionPath(repositoryId, first.id));
    expect(chatSessionDetailResponseSchema.parse(shown.body).data).toMatchObject({
      id: first.id,
      title: 'Sessions and tokens',
      messages: [],
    });

    const deleted = await agent.delete(sessionPath(repositoryId, first.id)).set(CSRF_HEADERS);
    expect(deleted.status).toBe(204);
    expect((await agent.get(sessionPath(repositoryId, first.id))).status).toBe(404);
    expect((await agent.delete(sessionPath(repositoryId, first.id)).set(CSRF_HEADERS)).status).toBe(
      404,
    );
  });

  it('lists the most recently used first, a page at a time', async () => {
    const repositoryId = await index({ embed: false });
    const created: ChatSession[] = [];
    for (let count = 0; count < 3; count += 1) {
      created.push(await createSession(repositoryId));
    }
    // Renaming the oldest makes it the most recent.
    await agent
      .patch(sessionPath(repositoryId, created[0]?.id ?? ''))
      .set(CSRF_HEADERS)
      .send({ title: 'Back on top' });

    const page = chatSessionsResponseSchema.parse(
      (await agent.get(sessionsPath(repositoryId)).query({ limit: 2 })).body,
    );
    expect(page.data.map((session) => session.id)).toEqual([created[0]?.id, created[2]?.id]);
    const next = chatSessionsResponseSchema.parse(
      (
        await agent
          .get(sessionsPath(repositoryId))
          .query({ limit: 2, cursor: page.meta.nextCursor ?? '' })
      ).body,
    );
    expect(next.data.map((session) => session.id)).toEqual([created[1]?.id]);
    expect(next.meta.nextCursor).toBeNull();
  });

  it('rejects what is not a session or a title', async () => {
    const repositoryId = await index({ embed: false });
    const session = await createSession(repositoryId);

    for (const body of [
      { scope: { pathPrefix: '../etc' } },
      { scope: { fileIds: [] } },
      { x: 1 },
    ]) {
      const response = await agent.post(sessionsPath(repositoryId)).set(CSRF_HEADERS).send(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    for (const body of [{}, { title: '' }, { title: 'x'.repeat(201) }, { title: 'a\u0000b' }]) {
      const response = await agent
        .patch(sessionPath(repositoryId, session.id))
        .set(CSRF_HEADERS)
        .send(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect((await agent.get(sessionPath(repositoryId, 'not-a-uuid'))).status).toBe(400);
  });

  it('are gone with their repository', async () => {
    const repositoryId = await index({ embed: false });
    const session = await createSession(repositoryId);

    await agent.delete(`${REPOSITORIES}/${repositoryId}`).set(CSRF_HEADERS);

    expect(await ctx.db.chatSession.findUnique({ where: { id: session.id } })).toBeNull();
  });
});

describe('POST /repositories/:repositoryId/chat/sessions/:sessionId/messages', () => {
  it('streams the sources, the answer and its validated citations, in this order', async () => {
    const repositoryId = await index();
    const session = await createSession(repositoryId);
    provider.streamParts = [
      'Sessions are renewed by ',
      'SessionStore.refreshToken [S1]',
      ' and by a helper that was never shown [S42].',
    ];

    const answer = await ask(repositoryId, session.id, { content: QUESTION });

    expect(answer.status).toBe(200);
    expect(answer.headers['content-type']).toBe('text/event-stream; charset=utf-8');
    expect(answer.headers['cache-control']).toBe('no-store');
    expect(answer.events.map((event) => event.event)).toEqual([
      'sources',
      'delta',
      'delta',
      'delta',
      'done',
    ]);
    const sources = sourcesOf(answer.events);
    expect(sources.map((source) => source.ref)).toEqual(
      sources.map((_, index) => `S${String(index + 1)}`),
    );
    expect(sources.some((source) => source.path === 'src/auth/session.ts')).toBe(true);
    expect(answer.events.slice(1, 4).map((event) => event.data)).toEqual(
      provider.streamParts.map((text) => ({ text })),
    );

    const done = chatDoneEventSchema.parse(answer.events[4]?.data);
    const s1 = sources[0];
    expect(done.citations).toEqual([
      {
        ref: 'S1',
        chunkId: s1?.chunkId,
        path: s1?.path,
        startLine: s1?.startLine,
        endLine: s1?.endLine,
      },
    ]);
    expect(done.grounded).toBe(true);
    expect(done.usage.inputTokens).toBeGreaterThan(0);
    expect(done.usage.outputTokens).toBeGreaterThan(0);

    const [question, stored] = await storedMessages(session.id);
    expect(question).toMatchObject({ role: 'user', content: QUESTION, status: 'complete' });
    expect(stored).toMatchObject({
      id: done.messageId,
      role: 'assistant',
      status: 'complete',
      content:
        'Sessions are renewed by SessionStore.refreshToken [S1] and by a helper that was never shown.',
      citations: done.citations,
      grounded: true,
      model: 'gemini-3.5-flash-lite',
      inputTokens: done.usage.inputTokens,
      outputTokens: done.usage.outputTokens,
    });
    const repository = await ctx.db.repository.findUniqueOrThrow({ where: { id: repositoryId } });
    expect(stored?.commitSha).toBe(repository.indexedCommitSha);
    expect(stored?.retrievalMeta).toMatchObject({
      promptVersion: 1,
      condensed: false,
      semantic: 'used',
      sources: sources.length,
      budgetTokens: 24_000,
    });

    const detail = chatSessionDetailResponseSchema.parse(
      (await agent.get(sessionPath(repositoryId, session.id))).body,
    ).data;
    expect(detail.title).toBe(QUESTION);
    expect(detail.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(detail.messages[1]?.citations).toEqual(done.citations);
  });

  it('sends the rules apart from the repository, and the sources as data', async () => {
    const repositoryId = await index();
    const session = await createSession(repositoryId);

    await ask(repositoryId, session.id, { content: QUESTION });

    const [call] = provider.streamCalls;
    expect(call).toMatchObject({ model: 'gemini-3.5-flash-lite', temperature: 0.2 });
    expect(call?.system).not.toContain('SessionStore');
    expect(call?.prompt).toContain('<repository name="octocat/sample"');
    expect(call?.prompt).toContain('<source id="S1" path="');
    expect(call?.prompt.trimEnd().endsWith(`<question>\n${QUESTION}\n</question>`)).toBe(true);
    const chatUsage = await ctx.db.aiUsage.findMany({
      where: { feature: { not: 'embedding' } },
      orderBy: { createdAt: 'asc' },
    });
    expect(chatUsage).toMatchObject([
      { feature: 'chat', model: 'gemini-embedding-2', success: true },
      { feature: 'chat', model: 'gemini-3.5-flash-lite', success: true },
    ]);
  });

  it('is not grounded when the answer cites nothing it was given', async () => {
    const repositoryId = await index();
    const session = await createSession(repositoryId);
    provider.streamParts = ['It is probably in utils.ts [S99].'];

    const answer = await ask(repositoryId, session.id, { content: QUESTION });

    const done = chatDoneEventSchema.parse(answer.events.at(-1)?.data);
    expect(done).toMatchObject({ citations: [], grounded: false });
    const [, stored] = await storedMessages(session.id);
    expect(stored).toMatchObject({ content: 'It is probably in utils.ts.', grounded: false });
  });

  describe('retrieval', () => {
    it('follows the graph from what search found, and notes how the sources relate', async () => {
      const repositoryId = await index();
      const session = await createSession(repositoryId, {
        scope: { pathPrefix: 'src/auth/session.ts' },
      });

      const answer = await ask(repositoryId, session.id, { content: 'What does SessionStore do?' });

      const sources = sourcesOf(answer.events);
      const refOf = (file: string) => sources.find((source) => source.path === file)?.ref;
      // Search was limited to session.ts; what it calls and what uses it came from the graph.
      expect(sources.map((source) => source.path).sort()).toEqual([
        'src/auth/routes.ts',
        'src/auth/session.ts',
        'src/crypto/sign.ts',
      ]);
      const prompt = provider.streamCalls[0]?.prompt ?? '';
      const related = sources.filter((source) => source.path !== 'src/auth/session.ts');
      for (const source of related) {
        expect(prompt).toContain(`<source id="${source.ref}" path="${source.path}"`);
        expect(prompt).toMatch(new RegExp(`<source id="${source.ref}"[^>]*related="true">`));
      }

      const notes = /<relationships>\n([\s\S]*?)\n<\/relationships>/.exec(prompt)?.[1]?.split('\n');
      const session_ = refOf('src/auth/session.ts') ?? '';
      const sign = refOf('src/crypto/sign.ts') ?? '';
      const routes = refOf('src/auth/routes.ts') ?? '';
      expect(notes).toEqual(
        expect.arrayContaining([
          `${session_} SessionStore.refreshToken calls ${sign} sign (src/crypto/sign.ts:1)`,
          `${routes} handleRefresh creates ${session_} SessionStore (src/auth/session.ts:4)`,
          `src/auth/session.ts (${session_}) is imported by: src/auth/routes.ts`,
          `src/crypto/sign.ts (${sign}) is imported by: src/auth/session.ts`,
        ]),
      );
    });

    it('searches for a follow-up as rewritten to stand alone, and never for a first question', async () => {
      const repositoryId = await index();
      const session = await createSession(repositoryId);
      provider.streamParts = ['SessionStore keeps sessions [S1].'];

      await ask(repositoryId, session.id, { content: 'What does SessionStore do?' });
      expect(provider.generateCalls).toEqual([]);
      expect(provider.embedCalls[0]?.texts).toEqual([
        'task: code retrieval | query: What does SessionStore do?',
      ]);

      provider.reset();
      provider.answer = '"Who calls SessionStore.refreshToken?"';
      const answer = await ask(repositoryId, session.id, { content: 'And who calls it?' });

      expect(answer.status).toBe(200);
      expect(provider.generateCalls).toHaveLength(1);
      expect(provider.generateCalls[0]).toMatchObject({
        system: CONDENSE_SYSTEM_INSTRUCTION,
        temperature: 0.1,
      });
      expect(provider.generateCalls[0]?.prompt).toContain(
        '<turn role="user">\nWhat does SessionStore do?\n</turn>\n<turn role="assistant">\nSessionStore keeps sessions [S1].\n</turn>',
      );
      expect(provider.embedCalls[0]?.texts).toEqual([
        'task: code retrieval | query: Who calls SessionStore.refreshToken?',
      ]);
      // The answer sees the question as asked, with the conversation.
      expect(provider.streamCalls[0]?.prompt).toContain(
        '<question>\nAnd who calls it?\n</question>',
      );
      expect(provider.streamCalls[0]?.prompt).toContain('<history>');
      const done = chatDoneEventSchema.parse(answer.events.at(-1)?.data);
      const rows = await ctx.db.aiUsage.findMany({ where: { feature: 'chat_condense' } });
      expect(rows).toHaveLength(1);
      // What asking cost includes the rewriting.
      const [, , , last] = await storedMessages(session.id);
      expect(last?.retrievalMeta).toMatchObject({ condensed: true });
      expect(done.usage.inputTokens).toBe(last?.inputTokens);
      expect(done.usage.inputTokens).toBeGreaterThan(rows[0]?.inputTokens ?? 0);
      // The title is the first question's.
      const detail = await ctx.db.chatSession.findUniqueOrThrow({ where: { id: session.id } });
      expect(detail.title).toBe('What does SessionStore do?');
    });
  });

  describe('when something goes wrong', () => {
    it('ends with an error event once the answer has started, and keeps what was written', async () => {
      const repositoryId = await index();
      const session = await createSession(repositoryId);
      provider.streamParts = ['Sessions are renewed [S1]', ' by a method that…'];
      provider.streamFailAfter = 1;

      const answer = await ask(repositoryId, session.id, { content: QUESTION });

      expect(answer.status).toBe(200);
      expect(answer.events.map((event) => event.event)).toEqual(['sources', 'delta', 'error']);
      expect(answer.events[2]?.data).toEqual({
        code: 'AI_UNAVAILABLE',
        message: 'The AI service could not answer. Try again shortly.',
      });
      const [, stored] = await storedMessages(session.id);
      expect(stored).toMatchObject({
        status: 'error',
        content: 'Sessions are renewed [S1]',
        grounded: true,
      });
      // Part of the answer was received: it is not asked for again.
      expect(provider.streamCalls).toHaveLength(1);
    });

    it('fails as an ordinary request, and stores nothing, when the quota is used up', async () => {
      // Nothing embedded, so nothing is spent on the question's vector.
      const repositoryId = await index({ embed: false });
      const session = await createSession(repositoryId);
      provider.fail('rate_limited', { retryAfterMs: 120_000 });

      const answer = await ask(repositoryId, session.id, { content: QUESTION });

      expect(answer.status).toBe(429);
      expect(answer.headers['content-type']).toContain('application/json');
      const error = errorOf(answer);
      expect(error.code).toBe('AI_QUOTA_EXHAUSTED');
      expect((error.details as { resetsAt: string }).resetsAt).toEqual(expect.any(String));
      expect(await storedMessages(session.id)).toEqual([]);
      const detail = await ctx.db.chatSession.findUniqueOrThrow({ where: { id: session.id } });
      expect(detail.title).toBe('New chat');
    });

    it('fails as an ordinary request when the AI service cannot be reached at all', async () => {
      const repositoryId = await index({ embed: false });
      const session = await createSession(repositoryId);
      provider.fail('unavailable', { times: Infinity });

      const answer = await ask(repositoryId, session.id, { content: QUESTION });

      expect(answer.status).toBe(502);
      expect(errorOf(answer).code).toBe('AI_UNAVAILABLE');
      expect(await storedMessages(session.id)).toEqual([]);
    });

    it('stops the AI service when the client goes away', async () => {
      const repositoryId = await index();
      const session = await createSession(repositoryId);
      provider.streamParts = ['Sessions are ', 'renewed [S1].'];
      const paused = provider.pauseNextStream();
      const server = ctx.app.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const client = new AbortController();

      try {
        const response = await fetch(
          `http://127.0.0.1:${String(port)}${sessionPath(repositoryId, session.id)}/messages`,
          {
            method: 'POST',
            headers: { ...CSRF_HEADERS, 'Content-Type': 'application/json', Cookie: sessionCookie },
            body: JSON.stringify({ content: QUESTION }),
            signal: client.signal,
          },
        );
        expect(response.status).toBe(200);
        await paused.reached;
        client.abort();

        await vi.waitFor(() => {
          expect(provider.abortedStreams).toBe(1);
        });
        await vi.waitFor(async () => {
          const [, stored] = await storedMessages(session.id);
          expect(stored).toMatchObject({ status: 'error', content: 'Sessions are ' });
        });
        expect(provider.streamCalls).toHaveLength(1);
        expect(
          await ctx.db.aiUsage.findFirst({ where: { feature: 'chat', errorCode: 'aborted' } }),
        ).not.toBeNull();
      } finally {
        server.close();
      }
    });
  });

  describe('access and limits', () => {
    it('asks for the agreement first on a private repository, and sends nothing', async () => {
      const repositoryId = await index({ target: privateRepo });
      const session = await createSession(repositoryId);

      const answer = await ask(repositoryId, session.id, { content: QUESTION });

      expect(answer.status).toBe(403);
      expect(errorOf(answer).code).toBe('AI_ACK_REQUIRED');
      expect(provider.embedCalls).toEqual([]);
      expect(provider.generateCalls).toEqual([]);
      expect(provider.streamCalls).toEqual([]);
      expect(await storedMessages(session.id)).toEqual([]);
    });

    it('answers about a private repository once its owner has agreed', async () => {
      const repositoryId = await index({ target: privateRepo, acknowledged: true });
      const session = await createSession(repositoryId);

      const answer = await ask(repositoryId, session.id, { content: QUESTION });

      expect(answer.status).toBe(200);
      expect(answer.events.at(-1)?.event).toBe('done');
    });

    it('cannot answer on a server without an AI key', async () => {
      const repositoryId = await index({ embed: false });
      const { agent: visitor } = await signIn(plain.app, github);
      const created = await visitor.post(sessionsPath(repositoryId)).set(CSRF_HEADERS).send({});
      const session = chatSessionResponseSchema.parse(created.body).data;

      const answer = await ask(repositoryId, session.id, { content: QUESTION }, visitor);

      expect(answer.status).toBe(503);
      expect(errorOf(answer).code).toBe('AI_UNAVAILABLE');
    });

    it('needs an index to answer from', async () => {
      const repositoryId = await index({ run: false });
      const session = await createSession(repositoryId);

      const answer = await ask(repositoryId, session.id, { content: QUESTION });

      expect(answer.status).toBe(409);
      expect(errorOf(answer).code).toBe('REPOSITORY_NOT_READY');
      expect(provider.streamCalls).toEqual([]);
    });

    it('gives another user 404 on every chat route, and spends nothing', async () => {
      const repositoryId = await index();
      const session = await createSession(repositoryId);
      const stranger = (await signIn(ctx.app, github, { user: HUBOT })).agent;

      const responses = [
        await stranger.get(sessionsPath(repositoryId)),
        await stranger.post(sessionsPath(repositoryId)).set(CSRF_HEADERS).send({}),
        await stranger.get(sessionPath(repositoryId, session.id)),
        await stranger
          .patch(sessionPath(repositoryId, session.id))
          .set(CSRF_HEADERS)
          .send({ title: 'Mine now' }),
        await stranger.delete(sessionPath(repositoryId, session.id)).set(CSRF_HEADERS),
      ];
      const asked = await ask(repositoryId, session.id, { content: QUESTION }, stranger);

      for (const response of [...responses, asked]) {
        expect(response.status).toBe(404);
        expect(errorOf(response)).toMatchObject({
          code: 'NOT_FOUND',
          message: 'Repository not found',
        });
      }
      expect(provider.streamCalls).toEqual([]);
      expect(await ctx.db.chatSession.count()).toBe(1);
    });

    it('does not reach a session through another repository of the same user', async () => {
      const repositoryId = await index();
      const otherId = await index({ target: otherRepo });
      const session = await createSession(repositoryId);

      for (const response of [
        await agent.get(sessionPath(otherId, session.id)),
        await agent.patch(sessionPath(otherId, session.id)).set(CSRF_HEADERS).send({ title: 'x' }),
        await agent.delete(sessionPath(otherId, session.id)).set(CSRF_HEADERS),
        await ask(otherId, session.id, { content: QUESTION }),
      ]) {
        expect(response.status).toBe(404);
        expect(errorOf(response).message).toBe('Chat session not found');
      }
      expect(provider.streamCalls).toEqual([]);
    });

    it('rejects what is not a question', async () => {
      const repositoryId = await index({ embed: false });
      const session = await createSession(repositoryId);

      for (const body of [
        {},
        { content: '' },
        { content: '   ' },
        { content: 'x'.repeat(4001) },
        { content: 'a\u0000b' },
        { content: 'ok', scope: { pathPrefix: '../x' } },
        { content: 'ok', extra: true },
      ]) {
        const answer = await ask(repositoryId, session.id, body);
        expect(answer.status, JSON.stringify(body)).toBe(400);
      }
      expect(provider.streamCalls).toEqual([]);
      expect((await ask(repositoryId, session.id, { content: 'x'.repeat(4000) })).status).toBe(200);
    });

    it('allows ten questions a minute for a user', async () => {
      const repositoryId = await index({ embed: false });

      // A session each, so that no follow-up is rewritten: the AI budget is not the limit here.
      for (let count = 0; count < 10; count += 1) {
        const session = await createSession(repositoryId);
        expect(
          (await ask(repositoryId, session.id, { content: `Question ${String(count)}` })).status,
        ).toBe(200);
      }
      const session = await createSession(repositoryId);
      const limited = await ask(repositoryId, session.id, { content: 'One more' });

      expect(limited.status).toBe(429);
      expect(errorOf(limited).code).toBe('RATE_LIMITED');
    });

    it('requires a session and the header of the web app', async () => {
      const repositoryId = await index({ embed: false });
      const session = await createSession(repositoryId);
      const messages = `${sessionPath(repositoryId, session.id)}/messages`;

      const anonymous = await request(ctx.app)
        .post(messages)
        .set(CSRF_HEADERS)
        .send({ content: QUESTION });
      const forged = await agent.post(messages).send({ content: QUESTION });

      expect(anonymous.status).toBe(401);
      expect(forged.status).toBe(403);
    });
  });

  it('writes neither the question nor the answer nor the code to the log', async () => {
    const repositoryId = await index();
    const session = await createSession(repositoryId);
    provider.streamParts = ['The quokka answer [S1].'];
    logLines.length = 0;

    await ask(repositoryId, session.id, { content: 'Where is the quokka renewed?' });
    provider.reset();
    provider.answer = 'Rewritten quokka question';
    await ask(repositoryId, session.id, { content: 'And the other quokka?' });

    const logged = logLines.join('');
    expect(logged).toContain('chat question answered');
    expect(logged).not.toContain('quokka');
    expect(logged).not.toContain('renewed-');
    expect(logged).not.toContain('signed:');
  });
});
