import { aiUsageResponseSchema, apiErrorSchema } from '@codeatlas/shared';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestContext,
  resetDatabase,
  resetRedis,
  type TestContext,
} from '../../../test/context.js';
import { createFakeAiProvider } from '../../../test/fakeAi.js';
import { createFakeGithub, HUBOT, type FakeGithub } from '../../../test/fakeGithub.js';
import { createTestAi } from '../../../test/indexing.js';
import { signIn } from '../../../test/signIn.js';
import { nextPacificMidnight } from '../../ai/pacific.js';

const USAGE = '/api/v1/usage';
const LIMITS = {
  GEMINI_EMBED_RPM: '40',
  GEMINI_EMBED_TPM: '9000',
  GEMINI_EMBED_RPD: '700',
};

const provider = createFakeAiProvider();
let ctx: TestContext;
/** The same application without an AI key. */
let plain: TestContext;
let github: FakeGithub;

beforeAll(async () => {
  ctx = await createTestContext({
    fetch: (...args) => github.fetch(...args),
    aiProvider: provider,
    env: LIMITS,
  });
  plain = await createTestContext({ fetch: (...args) => github.fetch(...args) });
});

beforeEach(async () => {
  await resetDatabase(ctx.db);
  await resetRedis(ctx.redis);
  provider.reset();
  github = createFakeGithub();
});

afterAll(async () => {
  await ctx.close();
  await plain.close();
});

describe('GET /usage', () => {
  it('shows every role with its model, its limits and nothing used at the start of a day', async () => {
    const { agent } = await signIn(ctx.app, github);

    const response = await agent.get(USAGE);

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const { data } = aiUsageResponseSchema.parse(response.body);
    expect(data).toEqual({
      configured: true,
      resetsAt: nextPacificMidnight(new Date()).toISOString(),
      roles: [
        {
          role: 'fast',
          model: 'gemini-3.5-flash-lite',
          requestsToday: 0,
          tokensToday: 0,
          limits: { requestsPerMinute: 15, tokensPerMinute: 250_000, requestsPerDay: 500 },
          blockedUntil: null,
        },
        {
          role: 'quality',
          model: 'gemini-3.8-flash',
          requestsToday: 0,
          tokensToday: 0,
          limits: { requestsPerMinute: 5, tokensPerMinute: 250_000, requestsPerDay: 20 },
          blockedUntil: null,
        },
        {
          role: 'embedding',
          model: 'gemini-embedding-2',
          requestsToday: 0,
          tokensToday: 0,
          // The limits this server was configured with.
          limits: { requestsPerMinute: 40, tokensPerMinute: 9_000, requestsPerDay: 700 },
          blockedUntil: null,
        },
      ],
    });
  });

  it('reflects what was used, by the worker as much as by this process', async () => {
    const { agent } = await signIn(ctx.app, github);
    // The worker has a client of its own; the count is shared through Redis.
    const worker = createTestAi(ctx, provider, { env: LIMITS });
    await worker.embed(['one text', 'another text', 'a third'], {
      feature: 'embedding',
      priority: 'background',
    });

    const { data } = aiUsageResponseSchema.parse((await agent.get(USAGE)).body);

    expect(data.roles.find((role) => role.role === 'embedding')).toMatchObject({
      requestsToday: 3,
      tokensToday: 7,
      blockedUntil: null,
    });
    expect(data.roles.find((role) => role.role === 'fast')).toMatchObject({ requestsToday: 0 });
  });

  it('says until when a role is paused after the service refused for quota', async () => {
    const { agent } = await signIn(ctx.app, github);
    const worker = createTestAi(ctx, provider, { env: LIMITS });
    provider.fail('rate_limited', { daily: true });
    await worker
      .embed(['one text'], { feature: 'embedding', priority: 'background' })
      .catch(() => undefined);

    const { data } = aiUsageResponseSchema.parse((await agent.get(USAGE)).body);

    expect(data.roles.find((role) => role.role === 'embedding')?.blockedUntil).toBe(data.resetsAt);
  });

  it('shows the same numbers to every signed-in user, and nothing about anyone', async () => {
    const octocat = await signIn(ctx.app, github);
    const hubot = await signIn(ctx.app, github, { user: HUBOT });
    const worker = createTestAi(ctx, provider, { env: LIMITS });
    await worker.embed(['one text'], { feature: 'embedding', priority: 'background' });

    const first = await octocat.agent.get(USAGE);
    const second = await hubot.agent.get(USAGE);

    expect(second.body).toEqual(first.body);
    expect(first.text).not.toMatch(/userId|repositoryId|octocat|hubot/);
  });

  it('says so when this server has no AI key', async () => {
    const { agent } = await signIn(plain.app, github);

    const response = await agent.get(USAGE);

    expect(response.status).toBe(200);
    expect(aiUsageResponseSchema.parse(response.body).data).toEqual({
      configured: false,
      resetsAt: nextPacificMidnight(new Date()).toISOString(),
      roles: [],
    });
  });

  it('requires a session', async () => {
    const response = await request(ctx.app).get(USAGE);

    expect(response.status).toBe(401);
    expect(apiErrorSchema.parse(response.body).error.code).toBe('UNAUTHENTICATED');
  });
});
