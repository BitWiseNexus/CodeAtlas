import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { resetRedis } from '../../test/context.js';
import { createRedis, waitForRedis, type Redis } from '../lib/redis.js';
import { createAiLimiter, INTERACTIVE_RESERVE, type AiLimiter } from './limiter.js';
import type { RoleLimits } from './types.js';

const LIMITS: RoleLimits = { requestsPerMinute: 10, tokensPerMinute: 1_000, requestsPerDay: 50 };
const GENEROUS: RoleLimits = {
  requestsPerMinute: 1_000,
  tokensPerMinute: 1_000_000,
  requestsPerDay: 10_000,
};

let redis: Redis;
/** The clock the limiter reads; tests move it. */
let now: Date;
let limiter: AiLimiter;

beforeAll(async () => {
  redis = createRedis(inject('redisUrl'), pino({ level: 'silent' }));
  await waitForRedis(redis);
});

beforeEach(async () => {
  await resetRedis(redis);
  // A Monday afternoon in winter: 07:45 Pacific, 15 seconds into a minute.
  now = new Date('2026-12-07T15:45:15Z');
  limiter = createAiLimiter({
    redis,
    limits: { embedding: LIMITS, fast: GENEROUS, quality: GENEROUS },
    now: () => now,
  });
});

afterAll(async () => {
  await redis.quit();
});

function advance(milliseconds: number): void {
  now = new Date(now.getTime() + milliseconds);
}

const one = { requests: 1, tokens: 10 };

describe('the per-minute windows', () => {
  it('lets calls through up to the request limit and then says when the minute ends', async () => {
    for (let call = 0; call < 10; call += 1) {
      expect(await limiter.acquire('embedding', one, 'interactive')).toEqual({ allowed: true });
    }
    expect(await limiter.acquire('embedding', one, 'interactive')).toEqual({
      allowed: false,
      scope: 'minute',
      retryAt: new Date('2026-12-07T15:46:00Z'),
      remaining: { requests: 0, tokens: 900 },
    });
  });

  it('starts again with the next minute', async () => {
    await limiter.acquire('embedding', { requests: 10, tokens: 10 }, 'interactive');
    expect((await limiter.acquire('embedding', one, 'interactive')).allowed).toBe(false);
    advance(45_000);
    expect((await limiter.acquire('embedding', one, 'interactive')).allowed).toBe(true);
  });

  it('counts tokens as well as requests', async () => {
    expect(
      (await limiter.acquire('embedding', { requests: 1, tokens: 900 }, 'interactive')).allowed,
    ).toBe(true);
    const refused = await limiter.acquire('embedding', { requests: 1, tokens: 200 }, 'interactive');
    expect(refused).toMatchObject({
      allowed: false,
      scope: 'minute',
      remaining: { requests: 9, tokens: 100 },
    });
    // A call that fits what is left still passes.
    expect(
      (await limiter.acquire('embedding', { requests: 1, tokens: 100 }, 'interactive')).allowed,
    ).toBe(true);
  });

  it('counts a refused call against nothing', async () => {
    await limiter.acquire('embedding', { requests: 9, tokens: 10 }, 'interactive');
    await limiter.acquire('embedding', { requests: 5, tokens: 10 }, 'interactive');
    await limiter.acquire('embedding', { requests: 5, tokens: 10 }, 'interactive');
    expect((await limiter.acquire('embedding', one, 'interactive')).allowed).toBe(true);
    expect(await limiter.snapshot('embedding')).toMatchObject({ requestsToday: 10 });
  });

  it('lets a call larger than a whole minute through when the minute is empty', async () => {
    // Waiting could never make it fit, so refusing it would block it forever.
    expect(
      (await limiter.acquire('embedding', { requests: 1, tokens: 5_000 }, 'interactive')).allowed,
    ).toBe(true);
    expect((await limiter.acquire('embedding', one, 'interactive')).allowed).toBe(false);
  });

  it('keeps the roles apart', async () => {
    await limiter.acquire('embedding', { requests: 10, tokens: 10 }, 'interactive');
    expect((await limiter.acquire('embedding', one, 'interactive')).allowed).toBe(false);
    expect((await limiter.acquire('fast', one, 'interactive')).allowed).toBe(true);
    expect((await limiter.acquire('quality', one, 'interactive')).allowed).toBe(true);
  });
});

describe('the daily window', () => {
  async function spend(requests: number): Promise<void> {
    for (let spent = 0; spent < requests; spent += 10) {
      expect(
        (await limiter.acquire('embedding', { requests: 10, tokens: 1 }, 'interactive')).allowed,
      ).toBe(true);
      advance(60_000);
    }
  }

  it('refuses everything once the day is used up, until midnight Pacific', async () => {
    await spend(50);
    expect(await limiter.acquire('embedding', one, 'interactive')).toEqual({
      allowed: false,
      scope: 'day',
      retryAt: new Date('2026-12-08T08:00:00Z'),
      remaining: { requests: 0, tokens: 0 },
    });
  });

  it('starts again at midnight Pacific, not at midnight UTC', async () => {
    await spend(50);
    now = new Date('2026-12-08T00:30:00Z');
    expect((await limiter.acquire('embedding', one, 'interactive')).allowed).toBe(false);
    now = new Date('2026-12-08T08:00:01Z');
    expect((await limiter.acquire('embedding', one, 'interactive')).allowed).toBe(true);
    expect(await limiter.snapshot('embedding')).toMatchObject({ requestsToday: 1 });
  });

  it('says how much of the day is left when a call asks for more than that', async () => {
    await spend(40);
    await limiter.acquire('embedding', { requests: 4, tokens: 1 }, 'interactive');
    // Six requests are left of the day and of this minute; eight do not fit, six do.
    expect(
      await limiter.acquire('embedding', { requests: 8, tokens: 1 }, 'interactive'),
    ).toMatchObject({ allowed: false, scope: 'minute', remaining: { requests: 6 } });
    expect(
      (await limiter.acquire('embedding', { requests: 6, tokens: 1 }, 'interactive')).allowed,
    ).toBe(true);
    expect(await limiter.acquire('embedding', one, 'interactive')).toMatchObject({
      allowed: false,
      scope: 'day',
    });
  });
});

describe('the share held back for people at the screen', () => {
  it('gives background work a fifth less of every limit', () => {
    expect(INTERACTIVE_RESERVE).toBe(0.2);
    expect(limiter.capacity('embedding', 'interactive')).toEqual(LIMITS);
    expect(limiter.capacity('embedding', 'background')).toEqual({
      requestsPerMinute: 8,
      tokensPerMinute: 800,
      requestsPerDay: 40,
    });
  });

  it('refuses background work at its share while an interactive call still passes', async () => {
    expect(
      (await limiter.acquire('embedding', { requests: 8, tokens: 10 }, 'background')).allowed,
    ).toBe(true);
    expect((await limiter.acquire('embedding', one, 'background')).allowed).toBe(false);
    expect((await limiter.acquire('embedding', one, 'interactive')).allowed).toBe(true);
    expect((await limiter.acquire('embedding', one, 'interactive')).allowed).toBe(true);
    expect((await limiter.acquire('embedding', one, 'interactive')).allowed).toBe(false);
  });

  it('never rounds a small limit down to nothing', () => {
    const tiny = createAiLimiter({
      redis,
      limits: {
        embedding: { requestsPerMinute: 1, tokensPerMinute: 1, requestsPerDay: 1 },
        fast: GENEROUS,
        quality: GENEROUS,
      },
    });
    expect(tiny.capacity('embedding', 'background')).toEqual({
      requestsPerMinute: 1,
      tokensPerMinute: 1,
      requestsPerDay: 1,
    });
  });
});

describe('correcting the token count', () => {
  it('adds what the service counted beyond the estimate, and gives back what it counted less', async () => {
    await limiter.acquire('embedding', { requests: 1, tokens: 500 }, 'interactive');
    await limiter.adjust('embedding', 300);
    expect(
      await limiter.acquire('embedding', { requests: 1, tokens: 300 }, 'interactive'),
    ).toMatchObject({ allowed: false, remaining: { tokens: 200 } });
    await limiter.adjust('embedding', -600);
    expect(
      (await limiter.acquire('embedding', { requests: 1, tokens: 300 }, 'interactive')).allowed,
    ).toBe(true);
    expect(await limiter.snapshot('embedding')).toMatchObject({ tokensToday: 500 });
  });

  it('never creates a window and never goes below zero', async () => {
    await limiter.adjust('embedding', 400);
    expect(await redis.keys('ai:limit:*')).toEqual([]);
    await limiter.acquire('embedding', { requests: 1, tokens: 10 }, 'interactive');
    await limiter.adjust('embedding', -500);
    expect(await limiter.snapshot('embedding')).toMatchObject({ tokensToday: 0 });
  });
});

describe('when the service itself refuses for quota', () => {
  it('keeps everyone away until the daily reset after a refusal for the day', async () => {
    const until = await limiter.block('embedding', 'day', null);
    expect(until).toEqual(new Date('2026-12-08T08:00:00Z'));
    expect(await limiter.acquire('embedding', one, 'interactive')).toEqual({
      allowed: false,
      scope: 'day',
      retryAt: until,
      remaining: { requests: 0, tokens: 0 },
    });
    expect(await limiter.snapshot('embedding')).toMatchObject({ blockedUntil: until });
    // Other roles have a quota of their own.
    expect((await limiter.acquire('fast', one, 'interactive')).allowed).toBe(true);
  });

  it('pauses for a minute at first and longer each time it happens again', async () => {
    const first = await limiter.block('embedding', 'minute', null);
    expect(first.getTime() - now.getTime()).toBe(60_000);
    expect(await limiter.acquire('embedding', one, 'interactive')).toMatchObject({
      allowed: false,
      scope: 'minute',
      retryAt: first,
    });
    const second = await limiter.block('embedding', 'minute', null);
    expect(second.getTime() - now.getTime()).toBe(120_000);
    const third = await limiter.block('embedding', 'minute', null);
    expect(third.getTime() - now.getTime()).toBe(240_000);
  });

  it('waits at least as long as the service asked', async () => {
    const until = await limiter.block('embedding', 'minute', 5 * 60_000);
    expect(until.getTime() - now.getTime()).toBe(5 * 60_000);
  });

  it('never pauses longer than half an hour for a per-minute refusal', async () => {
    let until = now;
    for (let strike = 0; strike < 12; strike += 1) {
      until = await limiter.block('embedding', 'minute', null);
    }
    expect(until.getTime() - now.getTime()).toBe(30 * 60_000);
  });
});

describe('snapshot', () => {
  it("reports the day's requests and tokens, and no block when there is none", async () => {
    expect(await limiter.snapshot('embedding')).toEqual({
      requestsToday: 0,
      tokensToday: 0,
      blockedUntil: null,
    });
    await limiter.acquire('embedding', { requests: 3, tokens: 120 }, 'background');
    advance(60_000);
    await limiter.acquire('embedding', { requests: 2, tokens: 30 }, 'interactive');
    expect(await limiter.snapshot('embedding')).toEqual({
      requestsToday: 5,
      tokensToday: 150,
      blockedUntil: null,
    });
    expect(limiter.resetsAt()).toEqual(new Date('2026-12-08T08:00:00Z'));
  });
});

describe('when Redis cannot be reached', () => {
  it('rejects instead of letting a call through uncounted', async () => {
    const offline = createRedis('redis://127.0.0.1:1', pino({ level: 'silent' }));
    const blind = createAiLimiter({
      redis: offline,
      limits: { embedding: LIMITS, fast: GENEROUS, quality: GENEROUS },
    });
    await expect(blind.acquire('embedding', one, 'interactive')).rejects.toThrow();
    offline.disconnect();
  });
});
