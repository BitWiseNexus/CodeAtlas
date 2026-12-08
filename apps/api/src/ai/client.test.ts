import { Writable } from 'node:stream';
import { aiUsageSchema } from '@codeatlas/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { resetDatabase, resetRedis } from '../../test/context.js';
import { createFakeAiProvider, fakeEmbedding, type FakeAiProvider } from '../../test/fakeAi.js';
import { createDb, type Db } from '../lib/db.js';
import { createLogger } from '../lib/logger.js';
import { createRedis, waitForRedis, type Redis } from '../lib/redis.js';
import { createAi, EMBEDDING_DIMENSIONS, type Ai, type AiCallContext } from './client.js';
import { createAiLimiter, type AiLimiter } from './limiter.js';
import {
  AiCallError,
  AiQuotaError,
  type AiProvider,
  type AiRole,
  type RoleLimits,
} from './types.js';

const MODELS: Record<AiRole, string> = {
  fast: 'test-fast',
  quality: 'test-quality',
  embedding: 'test-embedding',
};
const LIMITS: Record<AiRole, RoleLimits> = {
  fast: { requestsPerMinute: 10, tokensPerMinute: 10_000, requestsPerDay: 100 },
  quality: { requestsPerMinute: 5, tokensPerMinute: 10_000, requestsPerDay: 2 },
  embedding: { requestsPerMinute: 10, tokensPerMinute: 10_000, requestsPerDay: 100 },
};
const BACKGROUND: AiCallContext = { feature: 'embedding', priority: 'background' };
const INTERACTIVE: AiCallContext = { feature: 'search', priority: 'interactive' };

let db: Db;
let redis: Redis;
let provider: FakeAiProvider;
let limiter: AiLimiter;
let ai: Ai;
const logLines: string[] = [];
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
/** The clock of the limiter. */
let now: Date;

function build(with_: AiProvider = provider): Ai {
  return createAi({
    db,
    logger,
    limiter,
    provider: with_,
    models: MODELS,
    limits: LIMITS,
    retryDelayMs: 1,
  });
}

beforeAll(async () => {
  db = createDb(inject('databaseUrl'));
  redis = createRedis(inject('redisUrl'), logger);
  await waitForRedis(redis);
});

beforeEach(async () => {
  await resetDatabase(db);
  await resetRedis(redis);
  logLines.length = 0;
  now = new Date('2026-12-07T15:45:15Z');
  provider = createFakeAiProvider();
  limiter = createAiLimiter({ redis, limits: LIMITS, now: () => now });
  ai = build();
});

afterAll(async () => {
  await db.$disconnect();
  await redis.quit();
});

function usageRows() {
  return db.aiUsage.findMany({ orderBy: { createdAt: 'asc' } });
}

describe('embed', () => {
  it('returns one vector per text, in order, made with the configured model and size', async () => {
    const vectors = await ai.embed(['alpha beta', 'gamma'], BACKGROUND);

    expect(vectors).toEqual([fakeEmbedding('alpha beta'), fakeEmbedding('gamma')]);
    expect(provider.embedCalls).toEqual([
      { model: 'test-embedding', texts: ['alpha beta', 'gamma'], dimensions: EMBEDDING_DIMENSIONS },
    ]);
    expect(ai.embedding).toEqual({ model: 'test-embedding', dimensions: 768 });
  });

  it('calls nothing for no texts', async () => {
    expect(await ai.embed([], BACKGROUND)).toEqual([]);
    expect(provider.embedCalls).toEqual([]);
    expect(await usageRows()).toEqual([]);
  });

  it('counts every text as a request and records the call', async () => {
    await ai.embed(['one', 'two', 'three'], BACKGROUND);

    expect(await limiter.snapshot('embedding')).toMatchObject({ requestsToday: 3, tokensToday: 4 });
    expect(await usageRows()).toMatchObject([
      {
        feature: 'embedding',
        model: 'test-embedding',
        inputTokens: 4,
        outputTokens: 0,
        success: true,
        errorCode: null,
        userId: null,
        repositoryId: null,
      },
    ]);
  });

  it('corrects its estimate with the tokens the service counted', async () => {
    const counting: AiProvider = {
      ...provider,
      embed: async (request) => ({ ...(await provider.embed(request)), inputTokens: 250 }),
    };
    await build(counting).embed(['a short text'], BACKGROUND);

    expect(await limiter.snapshot('embedding')).toMatchObject({ tokensToday: 250 });
    expect(await usageRows()).toMatchObject([{ inputTokens: 250 }]);
  });

  it('refuses an answer with the wrong number or size of vectors', async () => {
    const short: AiProvider = {
      ...provider,
      embed: () => Promise.resolve({ vectors: [fakeEmbedding('only one')], inputTokens: null }),
    };
    await expect(build(short).embed(['one', 'two'], BACKGROUND)).rejects.toMatchObject({
      name: 'AiCallError',
      kind: 'invalid_request',
    });

    const small: AiProvider = {
      ...provider,
      embed: () => Promise.resolve({ vectors: [[0.6, 0.8]], inputTokens: null }),
    };
    await expect(build(small).embed(['one'], BACKGROUND)).rejects.toBeInstanceOf(AiCallError);

    const broken: AiProvider = {
      ...provider,
      embed: () =>
        Promise.resolve({
          vectors: [new Array<number>(EMBEDDING_DIMENSIONS).fill(Number.NaN)],
          inputTokens: null,
        }),
    };
    await expect(build(broken).embed(['one'], BACKGROUND)).rejects.toBeInstanceOf(AiCallError);
  });

  it('writes nothing of the text to the log', async () => {
    provider.fail('unavailable', { times: Infinity });
    await expect(ai.embed(['const password = "hunter2-secret"'], BACKGROUND)).rejects.toThrow();
    expect(logLines.length).toBeGreaterThan(0);
    expect(logLines.join('')).not.toContain('hunter2');
  });
});

describe('when the service cannot be reached', () => {
  it('tries again and succeeds', async () => {
    provider.fail('unavailable', { times: 2 });

    expect(await ai.embed(['alpha'], BACKGROUND)).toHaveLength(1);
    expect(provider.embedCalls).toHaveLength(3);
    // Reserved once, not once per attempt.
    expect(await limiter.snapshot('embedding')).toMatchObject({ requestsToday: 1 });
    expect(await usageRows()).toMatchObject([{ success: true }]);
  });

  it('gives up after three more tries', async () => {
    provider.fail('unavailable', { times: Infinity });

    await expect(ai.embed(['alpha'], BACKGROUND)).rejects.toMatchObject({
      name: 'AiCallError',
      kind: 'unavailable',
    });
    expect(provider.embedCalls).toHaveLength(4);
    expect(await usageRows()).toMatchObject([
      { success: false, errorCode: 'unavailable', inputTokens: 0 },
    ]);
  });

  it('treats a failure the provider did not classify the same way', async () => {
    let calls = 0;
    const buggy: AiProvider = {
      ...provider,
      embed: () => {
        calls += 1;
        return Promise.reject(new TypeError('not a provider error'));
      },
    };
    await expect(build(buggy).embed(['alpha'], BACKGROUND)).rejects.toMatchObject({
      kind: 'unavailable',
    });
    expect(calls).toBe(4);
  });

  it.each(['denied', 'model_not_found', 'invalid_request', 'blocked'] as const)(
    'does not try again after a failure that cannot pass (%s)',
    async (kind) => {
      provider.fail(kind);

      await expect(ai.embed(['alpha'], BACKGROUND)).rejects.toMatchObject({
        name: 'AiCallError',
        kind,
      });
      expect(provider.embedCalls).toHaveLength(1);
      expect(await usageRows()).toMatchObject([{ success: false, errorCode: kind }]);
    },
  );
});

describe('when the quota is used up', () => {
  it('refuses without calling the service once its own budget is spent', async () => {
    // Background work may use eight of the ten requests a minute.
    await ai.embed(['1', '2', '3', '4', '5', '6'], BACKGROUND);

    const refused = await ai.embed(['7', '8', '9'], BACKGROUND).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(AiQuotaError);
    expect(refused).toMatchObject({
      scope: 'minute',
      retryAt: new Date('2026-12-07T15:46:00Z'),
      remaining: { requests: 2 },
    });
    expect(provider.embedCalls).toHaveLength(1);
    // Someone at the screen still gets through.
    expect(await ai.embed(['query'], INTERACTIVE)).toHaveLength(1);
  });

  it('says what background work may use', () => {
    expect(ai.embeddingCapacity('background')).toEqual({
      requestsPerMinute: 8,
      tokensPerMinute: 8_000,
      requestsPerDay: 80,
    });
    expect(ai.embeddingCapacity('interactive')).toEqual(LIMITS.embedding);
  });

  it('keeps every caller away for a while when the service itself says the minute is used up', async () => {
    provider.fail('rate_limited', { retryAfterMs: 90_000 });

    const refused = await ai.embed(['alpha'], BACKGROUND).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(AiQuotaError);
    expect(refused).toMatchObject({ scope: 'minute', retryAt: new Date(now.getTime() + 90_000) });
    // Not tried again, and the next call does not reach the service at all.
    expect(provider.embedCalls).toHaveLength(1);
    await expect(ai.embed(['beta'], INTERACTIVE)).rejects.toBeInstanceOf(AiQuotaError);
    expect(provider.embedCalls).toHaveLength(1);
    expect(await usageRows()).toMatchObject([{ success: false, errorCode: 'rate_limited' }]);
    expect(logLines.join('')).toContain('the configured limits may be too high');
  });

  it('waits for the daily reset when the service says the day is used up', async () => {
    provider.fail('rate_limited', { daily: true });

    await expect(ai.embed(['alpha'], BACKGROUND)).rejects.toMatchObject({
      name: 'AiQuotaError',
      scope: 'day',
      retryAt: new Date('2026-12-08T08:00:00Z'),
    });
    const usage = await ai.usage();
    expect(usage.roles.find((role) => role.role === 'embedding')?.blockedUntil).toBe(
      '2026-12-08T08:00:00.000Z',
    );
  });
});

describe('generate', () => {
  it('answers with the model of the role asked for', async () => {
    provider.answer = 'An answer.';

    const result = await ai.generate(
      { role: 'quality', system: 'Be brief.', prompt: 'Why?', temperature: 0.2 },
      { feature: 'check', priority: 'interactive' },
    );

    expect(result).toEqual({
      text: 'An answer.',
      role: 'quality',
      model: 'test-quality',
      downgraded: false,
      inputTokens: 1,
      outputTokens: 3,
    });
    expect(provider.generateCalls).toEqual([
      { model: 'test-quality', system: 'Be brief.', prompt: 'Why?', temperature: 0.2 },
    ]);
    expect(await usageRows()).toMatchObject([
      { feature: 'check', model: 'test-quality', inputTokens: 1, outputTokens: 3, success: true },
    ]);
  });

  it('asks for JSON following a schema when one is given', async () => {
    provider.answer = '{"ok":true}';
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };

    await ai.generate(
      { role: 'fast', prompt: 'Is it?', responseJsonSchema: schema },
      { feature: 'architecture', priority: 'background' },
    );

    expect(provider.generateCalls).toEqual([
      { model: 'test-fast', prompt: 'Is it?', responseJsonSchema: schema },
    ]);
    expect(await usageRows()).toMatchObject([{ feature: 'architecture', success: true }]);
  });

  it('lets the fast model answer once the quality model has no requests left today', async () => {
    const context: AiCallContext = { feature: 'check', priority: 'interactive' };
    await ai.generate({ role: 'quality', prompt: 'one' }, context);
    await ai.generate({ role: 'quality', prompt: 'two' }, context);

    const third = await ai.generate({ role: 'quality', prompt: 'three' }, context);

    expect(third).toMatchObject({ role: 'fast', model: 'test-fast', downgraded: true });
    expect(provider.generateCalls.map((call) => call.model)).toEqual([
      'test-quality',
      'test-quality',
      'test-fast',
    ]);
  });

  it('does the same when it is the service that says the day is used up', async () => {
    provider.fail('rate_limited', { daily: true });

    const result = await ai.generate(
      { role: 'quality', prompt: 'one' },
      { feature: 'check', priority: 'interactive' },
    );

    expect(result).toMatchObject({ role: 'fast', downgraded: true });
    expect(await usageRows()).toMatchObject([
      { model: 'test-quality', success: false, errorCode: 'rate_limited' },
      { model: 'test-fast', success: true },
    ]);
  });

  it('does not downgrade for a minute that is used up', async () => {
    provider.fail('rate_limited');

    await expect(
      ai.generate(
        { role: 'quality', prompt: 'one' },
        { feature: 'check', priority: 'interactive' },
      ),
    ).rejects.toMatchObject({ name: 'AiQuotaError', scope: 'minute' });
    expect(provider.generateCalls).toHaveLength(1);
  });

  it('has nothing to fall back to from the fast model', async () => {
    provider.fail('rate_limited', { daily: true });

    await expect(
      ai.generate({ role: 'fast', prompt: 'one' }, { feature: 'check', priority: 'interactive' }),
    ).rejects.toMatchObject({ name: 'AiQuotaError', scope: 'day' });
    expect(provider.generateCalls).toHaveLength(1);
  });
});

describe('stream', () => {
  const CHAT: AiCallContext = { feature: 'chat', priority: 'interactive' };

  function collect() {
    const pieces: string[] = [];
    return { pieces, onText: (text: string) => pieces.push(text) };
  }

  it('hands the answer on piece by piece and resolves with the whole of it', async () => {
    provider.streamParts = ['Sessions ', 'are renewed ', 'in refreshToken [S1].'];
    const { pieces, onText } = collect();

    const result = await ai.stream(
      { role: 'fast', system: 'Rules.', prompt: 'Where are sessions renewed?', temperature: 0.2 },
      CHAT,
      { onText },
    );

    expect(pieces).toEqual(['Sessions ', 'are renewed ', 'in refreshToken [S1].']);
    expect(result).toEqual({
      text: 'Sessions are renewed in refreshToken [S1].',
      role: 'fast',
      model: 'test-fast',
      downgraded: false,
      inputTokens: 7,
      outputTokens: 11,
    });
    expect(provider.streamCalls).toEqual([
      {
        model: 'test-fast',
        system: 'Rules.',
        prompt: 'Where are sessions renewed?',
        temperature: 0.2,
      },
    ]);
    expect(await limiter.snapshot('fast')).toMatchObject({ requestsToday: 1, tokensToday: 7 });
    expect(await usageRows()).toMatchObject([
      { feature: 'chat', model: 'test-fast', inputTokens: 7, outputTokens: 11, success: true },
    ]);
  });

  it('tries again while nothing has been handed on', async () => {
    provider.fail('unavailable');
    const { pieces, onText } = collect();

    const result = await ai.stream({ role: 'fast', prompt: 'q' }, CHAT, { onText });

    expect(result.text).toBe('OK');
    expect(pieces).toEqual(['OK']);
    expect(provider.streamCalls).toHaveLength(2);
  });

  it('never tries again once part of the answer has been handed on', async () => {
    provider.streamParts = ['first ', 'second'];
    provider.streamFailAfter = 1;
    const { pieces, onText } = collect();

    await expect(ai.stream({ role: 'fast', prompt: 'q' }, CHAT, { onText })).rejects.toMatchObject({
      name: 'AiCallError',
      kind: 'unavailable',
    });
    expect(pieces).toEqual(['first ']);
    expect(provider.streamCalls).toHaveLength(1);
    expect(await usageRows()).toMatchObject([{ success: false, errorCode: 'unavailable' }]);
  });

  it('ends with an aborted error, not tried again, when the signal is aborted', async () => {
    provider.streamParts = ['first ', 'second'];
    const paused = provider.pauseNextStream();
    const controller = new AbortController();
    const { pieces, onText } = collect();

    const answer = ai.stream({ role: 'fast', prompt: 'a question' }, CHAT, {
      onText,
      signal: controller.signal,
    });
    await paused.reached;
    controller.abort();

    await expect(answer).rejects.toEqual(new AiCallError('aborted'));
    expect(pieces).toEqual(['first ']);
    expect(provider.abortedStreams).toBe(1);
    expect(provider.streamCalls).toHaveLength(1);
    // The service received the question, so it counts.
    expect(await usageRows()).toMatchObject([
      { success: false, errorCode: 'aborted', inputTokens: 3 },
    ]);
  });

  it('fails as blocked when the service writes nothing', async () => {
    provider.streamParts = [];

    await expect(
      ai.stream({ role: 'fast', prompt: 'q' }, CHAT, { onText: () => undefined }),
    ).rejects.toEqual(new AiCallError('blocked'));
  });

  it('refuses without calling the service when the budget is spent', async () => {
    provider.fail('rate_limited', { daily: true });
    await expect(
      ai.stream({ role: 'fast', prompt: 'q' }, CHAT, { onText: () => undefined }),
    ).rejects.toBeInstanceOf(AiQuotaError);

    await expect(
      ai.stream({ role: 'fast', prompt: 'q' }, CHAT, { onText: () => undefined }),
    ).rejects.toMatchObject({ name: 'AiQuotaError', scope: 'day' });
    expect(provider.streamCalls).toHaveLength(1);
  });
});

describe('canAfford', () => {
  it('says whether today still has room for the calls, at the priority asked', async () => {
    // The quality role allows two requests a day; background work may use one of them.
    expect(await ai.canAfford('quality', 1, 'background')).toBe(true);
    expect(await ai.canAfford('quality', 2, 'background')).toBe(false);
    expect(await ai.canAfford('quality', 2, 'interactive')).toBe(true);

    await ai.generate({ role: 'quality', prompt: 'One.' }, BACKGROUND);
    expect(await ai.canAfford('quality', 1, 'background')).toBe(false);
    expect(await ai.canAfford('quality', 1, 'interactive')).toBe(true);
    expect(provider.generateCalls).toHaveLength(1);
  });

  it('says no while the service refuses the role', async () => {
    provider.fail('rate_limited');
    await expect(ai.generate({ role: 'fast', prompt: 'Hi' }, BACKGROUND)).rejects.toThrow(
      AiQuotaError,
    );

    expect(await ai.canAfford('fast', 1, 'interactive')).toBe(false);
  });
});

describe('usage', () => {
  it("reports each role's model, limits and use today", async () => {
    await ai.embed(['one', 'two'], BACKGROUND);
    await ai.generate({ role: 'fast', prompt: 'abcdefgh' }, INTERACTIVE);

    const usage = await ai.usage();

    expect(aiUsageSchema.parse(usage)).toEqual(usage);
    expect(usage).toEqual({
      configured: true,
      resetsAt: '2026-12-08T08:00:00.000Z',
      roles: [
        {
          role: 'fast',
          model: 'test-fast',
          requestsToday: 1,
          tokensToday: 2,
          limits: LIMITS.fast,
          blockedUntil: null,
        },
        {
          role: 'quality',
          model: 'test-quality',
          requestsToday: 0,
          tokensToday: 0,
          limits: LIMITS.quality,
          blockedUntil: null,
        },
        {
          role: 'embedding',
          model: 'test-embedding',
          requestsToday: 2,
          tokensToday: 2,
          limits: LIMITS.embedding,
          blockedUntil: null,
        },
      ],
    });
  });
});

describe('checkModels', () => {
  it('says nothing when the service knows every configured model', async () => {
    await ai.checkModels();
    expect(logLines).toEqual([]);
  });

  it('names the setting of a model the service does not know', async () => {
    provider.missingModels.add('test-quality');

    await ai.checkModels();

    const logged = logLines.join('');
    expect(logged).toContain('GEMINI_MODEL_QUALITY');
    expect(logged).toContain('test-quality');
    expect(logged).not.toContain('GEMINI_MODEL_FAST');
    expect(logged).not.toContain('GEMINI_EMBEDDING_MODEL');
  });

  it('says so when the key is refused', async () => {
    provider.fail('denied');

    await ai.checkModels();

    expect(logLines.join('')).toContain('GEMINI_API_KEY');
  });

  it('never throws, whatever the service does', async () => {
    provider.fail('unavailable', { times: Infinity });
    await expect(ai.checkModels()).resolves.toBeUndefined();
  });
});
