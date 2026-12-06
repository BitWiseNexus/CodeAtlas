import { generateKeyPairSync } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestContext,
  resetDatabase,
  resetRedis,
  type TestContext,
} from '../../../test/context.js';
import {
  createFakeGithub,
  FAKE_CLIENT_ID,
  OCTOCAT,
  type FakeGithub,
  type FakeInstallation,
} from '../../../test/fakeGithub.js';
import { tokenCipherFromEnv } from '../../lib/crypto.js';
import { createLogger, type Logger } from '../../lib/logger.js';
import { createRedis } from '../../lib/redis.js';
import { createGithubModule, InstallationNotFoundError, type GithubModule } from './index.js';

let ctx: TestContext;
let fake: FakeGithub;
let github: GithubModule;
let installation: FakeInstallation;

function buildModule(
  overrides: { redis?: TestContext['redis']; privateKey?: string; logger?: Logger } = {},
): GithubModule {
  return createGithubModule({
    env:
      overrides.privateKey === undefined
        ? ctx.env
        : { ...ctx.env, GITHUB_APP_PRIVATE_KEY: overrides.privateKey },
    db: ctx.db,
    redis: overrides.redis ?? ctx.redis,
    logger: overrides.logger ?? ctx.logger,
    cipher: tokenCipherFromEnv(ctx.env),
    fetch: (...args) => fake.fetch(...args),
  });
}

function cacheKey(): string {
  return `github:installation-token:${String(installation.id)}`;
}

/** Names of the repositories the client can see, which proves GitHub accepts its token. */
async function visibleTo(octokit: Awaited<ReturnType<GithubModule['getInstallationOctokit']>>) {
  const { data } = await octokit.rest.apps.listReposAccessibleToInstallation();
  return data.repositories.map((repository) => repository.full_name);
}

beforeAll(async () => {
  ctx = await createTestContext();
});

beforeEach(async () => {
  await resetDatabase(ctx.db);
  await resetRedis(ctx.redis);
  fake = createFakeGithub();
  github = buildModule();
  installation = fake.install({
    account: OCTOCAT,
    repositories: [
      fake.addRepository({ owner: 'octocat', name: 'hello-world', private: true }),
      fake.addRepository({ owner: 'octocat', name: 'spoon-knife' }),
    ],
  });
});

afterAll(async () => {
  await ctx.close();
});

describe('getInstallationOctokit', () => {
  it('returns a client that acts as the installation', async () => {
    const octokit = await github.getInstallationOctokit(BigInt(installation.id));

    expect(await visibleTo(octokit)).toEqual(['octocat/hello-world', 'octocat/spoon-knife']);
  });

  it('authenticates as the app with a short-lived RS256 JWT issued by the client ID', async () => {
    const before = Math.floor(Date.now() / 1000);

    await github.getInstallationOctokit(BigInt(installation.id));

    // The fake only records a JWT after verifying its signature with the app's public key.
    expect(fake.appJwts).toHaveLength(1);
    const [claims] = fake.appJwts;
    expect(claims?.iss).toBe(FAKE_CLIENT_ID);
    // Back-dated a minute against clock drift, and well inside GitHub's ten-minute limit.
    expect(claims?.iat).toBeLessThanOrEqual(before - 59);
    expect(claims?.iat).toBeGreaterThanOrEqual(before - 62);
    expect((claims?.exp ?? 0) - before).toBeGreaterThan(8 * 60);
    expect((claims?.exp ?? 0) - before).toBeLessThanOrEqual(10 * 60);
  });

  it('mints once and serves later requests from the cache, across module instances', async () => {
    await github.getInstallationOctokit(BigInt(installation.id));
    const again = await github.getInstallationOctokit(BigInt(installation.id));
    // A second process (the worker) shares the cache through Redis.
    const elsewhere = await buildModule().getInstallationOctokit(BigInt(installation.id));

    expect(fake.calls.installationToken).toBe(1);
    expect(await visibleTo(again)).toHaveLength(2);
    expect(await visibleTo(elsewhere)).toHaveLength(2);
  });

  it('caches the token encrypted, for less than its one-hour life', async () => {
    await github.getInstallationOctokit(BigInt(installation.id));

    const cached = (await ctx.redis.get(cacheKey())) ?? '';
    const [token = ''] = fake.issuedTokens;
    expect(token).toMatch(/^ghs_/);
    expect(cached).not.toBe('');
    expect(cached).not.toContain(token);
    expect(Buffer.from(cached).toString('base64')).not.toContain(token);

    const ttlMs = await ctx.redis.pttl(cacheKey());
    expect(ttlMs).toBeGreaterThan(50 * 60 * 1000);
    expect(ttlMs).toBeLessThanOrEqual(55 * 60 * 1000);
  });

  it('never writes an installation token to the database', async () => {
    await github.getInstallationOctokit(BigInt(installation.id));

    const [token = ''] = fake.issuedTokens;
    const tables = await ctx.db.$queryRaw<{ dump: string }[]>`
      SELECT coalesce(string_agg(t::text, ' '), '') AS dump FROM github_installations t
      UNION ALL
      SELECT coalesce(string_agg(t::text, ' '), '') FROM github_credentials t
    `;
    for (const { dump } of tables) {
      expect(dump).not.toContain(token);
    }
  });

  it.each([
    ['not JSON', 'garbage'],
    ['JSON of the wrong shape', JSON.stringify({ token: 'ghs_plaintext' })],
    [
      'ciphertext that was tampered with',
      JSON.stringify({ keyVersion: 1, data: Buffer.alloc(64, 1).toString('base64') }),
    ],
  ])('ignores a cached value that is %s and mints a new token', async (_label, value) => {
    await ctx.redis.set(cacheKey(), value, 'EX', 600);

    const octokit = await github.getInstallationOctokit(BigInt(installation.id));

    expect(fake.calls.installationToken).toBe(1);
    expect(await visibleTo(octokit)).toHaveLength(2);
  });

  it('still works when Redis is unreachable, minting each time', async () => {
    const unreachable = createRedis('redis://127.0.0.1:1', ctx.logger);
    const withoutCache = buildModule({ redis: unreachable });

    const first = await withoutCache.getInstallationOctokit(BigInt(installation.id));
    await withoutCache.getInstallationOctokit(BigInt(installation.id));

    expect(await visibleTo(first)).toHaveLength(2);
    expect(fake.calls.installationToken).toBe(2);
    unreachable.disconnect();
  });

  it('reports an installation that no longer exists', async () => {
    fake.uninstall(installation.id);

    await expect(github.getInstallationOctokit(BigInt(installation.id))).rejects.toBeInstanceOf(
      InstallationNotFoundError,
    );
    expect(await ctx.redis.exists(cacheKey())).toBe(0);
  });

  it.each(['network', 'server-error'] as const)(
    'fails with GITHUB_UNAVAILABLE when GitHub answers with a %s',
    async (mode) => {
      fake.failWith(mode);

      await expect(github.getInstallationOctokit(BigInt(installation.id))).rejects.toMatchObject({
        code: 'GITHUB_UNAVAILABLE',
        status: 502,
      });
    },
  );

  it('fails with GITHUB_UNAVAILABLE, and says why in the log, when the private key is not the app’s', async () => {
    const lines: string[] = [];
    const logger = createLogger(
      { NODE_ENV: 'test', LOG_LEVEL: 'debug' },
      'api',
      new Writable({
        write(chunk: Buffer, _encoding, callback) {
          lines.push(chunk.toString());
          callback();
        },
      }),
    );
    const otherKey = Buffer.from(
      generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
        type: 'pkcs1',
        format: 'pem',
      }),
    ).toString('base64');
    const misconfigured = buildModule({ privateKey: otherKey, logger });

    await expect(
      misconfigured.getInstallationOctokit(BigInt(installation.id)),
    ).rejects.toMatchObject({ code: 'GITHUB_UNAVAILABLE' });

    const log = lines.join('');
    expect(log).toMatch(/GITHUB_APP_PRIVATE_KEY/);
    expect(log).not.toContain(otherKey.slice(0, 40));
    expect(log).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}\./);
  });

  it('logs neither the token nor the app JWT, even at debug level', async () => {
    const lines: string[] = [];
    const logger = createLogger(
      { NODE_ENV: 'test', LOG_LEVEL: 'debug' },
      'api',
      new Writable({
        write(chunk: Buffer, _encoding, callback) {
          lines.push(chunk.toString());
          callback();
        },
      }),
    );

    const octokit = await buildModule({ logger }).getInstallationOctokit(BigInt(installation.id));
    await visibleTo(octokit);

    const log = lines.join('');
    expect(log).toMatch(/installation token minted/);
    for (const token of fake.issuedTokens) {
      expect(log).not.toContain(token);
    }
    expect(log).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}\./);
  });
});
