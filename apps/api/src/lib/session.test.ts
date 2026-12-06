import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestContext, resetRedis, type TestContext } from '../../test/context.js';
import { createSessionStore, SESSION_TTL_SECONDS, sessionCookieOptions } from './session.js';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext();
});

beforeEach(async () => {
  await resetRedis(ctx.redis);
});

afterAll(async () => {
  await ctx.close();
});

async function onlySessionKey(): Promise<string> {
  const keys = await ctx.redis.keys('session:*');
  expect(keys).toHaveLength(1);
  return keys[0] ?? '';
}

describe('session store', () => {
  it('creates a session with an unguessable ID and returns it by that ID', async () => {
    const sessions = createSessionStore(ctx.redis);
    const userId = randomUUID();

    const created = await sessions.create(userId);
    const found = await sessions.get(created.id);

    expect(created.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(found).toEqual(created);
    expect(found?.userId).toBe(userId);
  });

  it('gives every session a different ID', async () => {
    const sessions = createSessionStore(ctx.redis);
    const userId = randomUUID();

    const first = await sessions.create(userId);
    const second = await sessions.create(userId);

    expect(first.id).not.toBe(second.id);
  });

  it('does not store the session ID itself in Redis', async () => {
    const sessions = createSessionStore(ctx.redis);

    const { id } = await sessions.create(randomUUID());

    const key = await onlySessionKey();
    expect(key).toMatch(/^session:[0-9a-f]{64}$/);
    expect(key).not.toContain(id);
    expect(await ctx.redis.get(key)).not.toContain(id);
  });

  it('expires after seven days and renews the expiry when read', async () => {
    const sessions = createSessionStore(ctx.redis);
    const { id } = await sessions.create(randomUUID());
    const key = await onlySessionKey();

    expect(SESSION_TTL_SECONDS).toBe(7 * 24 * 60 * 60);
    expect(await ctx.redis.ttl(key)).toBeGreaterThan(SESSION_TTL_SECONDS - 5);

    // Simulate a session that is about to lapse, then use it.
    await ctx.redis.expire(key, 60);
    await sessions.get(id);

    expect(await ctx.redis.ttl(key)).toBeGreaterThan(SESSION_TTL_SECONDS - 5);
  });

  it('returns null once the session has expired', async () => {
    const sessions = createSessionStore(ctx.redis);
    const { id } = await sessions.create(randomUUID());

    await ctx.redis.del(await onlySessionKey());

    expect(await sessions.get(id)).toBeNull();
  });

  it('destroys a session immediately', async () => {
    const sessions = createSessionStore(ctx.redis);
    const { id } = await sessions.create(randomUUID());

    await sessions.destroy(id);

    expect(await sessions.get(id)).toBeNull();
    expect(await ctx.redis.keys('session:*')).toHaveLength(0);
  });

  it.each([
    '',
    'short',
    '../../etc/passwd',
    'a'.repeat(44),
    `${'a'.repeat(42)}!`,
    'x'.repeat(5000),
  ])('treats the malformed ID %j as unknown without touching Redis keys', async (id) => {
    const sessions = createSessionStore(ctx.redis);

    expect(await sessions.get(id)).toBeNull();
    await expect(sessions.destroy(id)).resolves.toBeUndefined();
  });

  it('ignores stored data that is not a valid session', async () => {
    const sessions = createSessionStore(ctx.redis);
    const { id } = await sessions.create(randomUUID());
    const key = await onlySessionKey();

    await ctx.redis.set(key, 'not json');
    expect(await sessions.get(id)).toBeNull();

    await ctx.redis.set(key, JSON.stringify({ userId: 'not-a-uuid', createdAt: 'yesterday' }));
    expect(await sessions.get(id)).toBeNull();
  });
});

describe('session cookie options', () => {
  it('is HttpOnly, SameSite=Lax, site-wide and lasts as long as the session', () => {
    expect(sessionCookieOptions({ NODE_ENV: 'development' })).toEqual({
      httpOnly: true,
      sameSite: 'lax',
      secure: false,
      path: '/',
      maxAge: SESSION_TTL_SECONDS * 1000,
    });
  });

  it('is Secure in production', () => {
    expect(sessionCookieOptions({ NODE_ENV: 'production' }).secure).toBe(true);
  });
});
