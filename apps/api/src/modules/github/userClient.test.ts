import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestContext,
  resetDatabase,
  resetRedis,
  type TestContext,
} from '../../../test/context.js';
import { createFakeGithub, type FakeGithub } from '../../../test/fakeGithub.js';
import { sha256Base64Url, tokenCipherFromEnv } from '../../lib/crypto.js';
import { createRedis } from '../../lib/redis.js';
import { createGithubModule, type GithubModule } from './index.js';

const REDIRECT_URI = 'http://localhost:5173/api/v1/auth/github/callback';

let ctx: TestContext;
let fake: FakeGithub;
let github: GithubModule;

function buildModule(overrides: { redis?: TestContext['redis'] } = {}): GithubModule {
  return createGithubModule({
    env: ctx.env,
    db: ctx.db,
    redis: overrides.redis ?? ctx.redis,
    logger: ctx.logger,
    cipher: tokenCipherFromEnv(ctx.env),
    fetch: (...args) => fake.fetch(...args),
  });
}

beforeAll(async () => {
  ctx = await createTestContext();
});

beforeEach(async () => {
  await resetDatabase(ctx.db);
  await resetRedis(ctx.redis);
  fake = createFakeGithub();
  github = buildModule();
});

afterAll(async () => {
  await ctx.close();
});

/** Creates a user whose GitHub credentials came from a real (fake-GitHub) authorization. */
async function connectUser(): Promise<string> {
  const codeVerifier = 'verifier-'.repeat(5);
  const url = github.authorizeUrl({
    state: 'state',
    codeChallenge: sha256Base64Url(codeVerifier),
    redirectUri: REDIRECT_URI,
  });
  const { code } = fake.approve(url);
  const { profile, credentials } = await github.exchangeCode({
    code,
    codeVerifier,
    redirectUri: REDIRECT_URI,
  });

  const user = await ctx.db.user.create({
    data: { githubUserId: profile.githubUserId, login: profile.login },
  });
  await github.saveCredentials(ctx.db, user.id, credentials);
  return user.id;
}

async function expireAccessToken(userId: string): Promise<void> {
  await ctx.db.githubCredential.update({
    where: { userId },
    data: { accessTokenExpiresAt: new Date(Date.now() - 60_000) },
  });
}

/** Whether GitHub accepts the token inside this client. */
async function works(octokit: Awaited<ReturnType<GithubModule['getUserOctokit']>>) {
  const { data } = await octokit.rest.users.getAuthenticated();
  return data.login;
}

describe('getUserOctokit', () => {
  it('returns a client that acts as the user, without refreshing a valid token', async () => {
    const userId = await connectUser();

    const octokit = await github.getUserOctokit(userId);

    expect(await works(octokit)).toBe('octocat');
    expect(fake.calls.refresh).toBe(0);
  });

  it('requires re-authentication when the user has no stored credentials', async () => {
    const user = await ctx.db.user.create({ data: { githubUserId: 1n, login: 'nobody' } });

    await expect(github.getUserOctokit(user.id)).rejects.toMatchObject({
      code: 'GITHUB_REAUTH_REQUIRED',
      status: 401,
    });
  });

  it('refreshes an expired token and stores the new pair encrypted', async () => {
    const userId = await connectUser();
    const [oldAccess = '', oldRefresh = ''] = fake.issuedTokens;
    await expireAccessToken(userId);

    const octokit = await github.getUserOctokit(userId);

    expect(fake.calls.refresh).toBe(1);
    expect(await works(octokit)).toBe('octocat');
    expect(fake.acceptsAccessToken(oldAccess)).toBe(false);

    const row = await ctx.db.githubCredential.findUniqueOrThrow({ where: { userId } });
    expect(row.accessTokenExpiresAt?.getTime()).toBeGreaterThan(Date.now() + 7 * 3_600_000);
    const stored = Buffer.concat([
      Buffer.from(row.accessTokenEnc),
      Buffer.from(row.refreshTokenEnc ?? []),
    ]).toString('latin1');
    for (const token of [...fake.issuedTokens, oldRefresh]) {
      expect(stored).not.toContain(token);
    }

    // The refreshed token is reused; there is no second refresh.
    await github.getUserOctokit(userId);
    expect(fake.calls.refresh).toBe(1);
  });

  it('refreshes a token that is about to expire, not only one that already has', async () => {
    const userId = await connectUser();
    await ctx.db.githubCredential.update({
      where: { userId },
      data: { accessTokenExpiresAt: new Date(Date.now() + 60_000) },
    });

    await github.getUserOctokit(userId);

    expect(fake.calls.refresh).toBe(1);
  });

  it('never refreshes a token that does not expire', async () => {
    const userId = await connectUser();
    await ctx.db.githubCredential.update({
      where: { userId },
      data: { accessTokenExpiresAt: null },
    });

    expect(await works(await github.getUserOctokit(userId))).toBe('octocat');
    expect(fake.calls.refresh).toBe(0);
  });

  it('uses the single-use refresh token once when many requests find the token expired', async () => {
    const userId = await connectUser();
    await expireAccessToken(userId);
    // Slow GitHub down so every caller arrives while the first refresh is still running.
    fake.delayTokenRequests(300);
    // A second module instance stands in for another API or worker process.
    const otherProcess = buildModule();

    const clients = await Promise.all([
      github.getUserOctokit(userId),
      otherProcess.getUserOctokit(userId),
      github.getUserOctokit(userId),
      otherProcess.getUserOctokit(userId),
      github.getUserOctokit(userId),
    ]);

    expect(fake.calls.refresh).toBe(1);
    for (const octokit of clients) {
      expect(await works(octokit)).toBe('octocat');
    }
    expect(await ctx.redis.keys('lock:github-refresh:*')).toHaveLength(0);
  });

  it('clears the credentials and requires re-authentication when GitHub rejects the refresh token', async () => {
    const userId = await connectUser();
    await expireAccessToken(userId);
    // Spend the refresh token behind the application's back.
    const [, refreshToken = ''] = fake.issuedTokens;
    await fake.fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      body: JSON.stringify({
        client_id: ctx.env.GITHUB_APP_CLIENT_ID,
        client_secret: ctx.env.GITHUB_APP_CLIENT_SECRET,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
    });

    await expect(github.getUserOctokit(userId)).rejects.toMatchObject({
      code: 'GITHUB_REAUTH_REQUIRED',
    });

    expect(await ctx.db.githubCredential.count()).toBe(0);
    expect(await ctx.db.user.count()).toBe(1);
  });

  it('requires re-authentication when the refresh token itself has expired', async () => {
    const userId = await connectUser();
    await ctx.db.githubCredential.update({
      where: { userId },
      data: {
        accessTokenExpiresAt: new Date(Date.now() - 60_000),
        refreshTokenExpiresAt: new Date(Date.now() - 60_000),
      },
    });

    await expect(github.getUserOctokit(userId)).rejects.toMatchObject({
      code: 'GITHUB_REAUTH_REQUIRED',
    });

    expect(fake.calls.refresh).toBe(0);
    expect(await ctx.db.githubCredential.count()).toBe(0);
  });

  it.each(['network', 'server-error'] as const)(
    'keeps the credentials when GitHub is unavailable during a refresh (%s)',
    async (mode) => {
      const userId = await connectUser();
      await expireAccessToken(userId);
      fake.failWith(mode);

      await expect(github.getUserOctokit(userId)).rejects.toMatchObject({
        code: 'GITHUB_UNAVAILABLE',
        status: 502,
      });

      expect(await ctx.db.githubCredential.count()).toBe(1);
      expect(await ctx.redis.keys('lock:github-refresh:*')).toHaveLength(0);

      // Once GitHub is back the same refresh token still works.
      fake.failWith(null);
      expect(await works(await github.getUserOctokit(userId))).toBe('octocat');
    },
  );

  it('keeps the credentials when the refresh is rejected because of the app configuration', async () => {
    const userId = await connectUser();
    await expireAccessToken(userId);
    const misconfigured = createGithubModule({
      env: { ...ctx.env, GITHUB_APP_CLIENT_SECRET: 'wrong-secret' },
      db: ctx.db,
      redis: ctx.redis,
      logger: ctx.logger,
      cipher: tokenCipherFromEnv(ctx.env),
      fetch: (...args) => fake.fetch(...args),
    });

    await expect(misconfigured.getUserOctokit(userId)).rejects.toMatchObject({
      code: 'GITHUB_UNAVAILABLE',
    });

    expect(await ctx.db.githubCredential.count()).toBe(1);
  });

  it('does not refresh without the lock when Redis is down', async () => {
    const userId = await connectUser();
    await expireAccessToken(userId);
    const unreachable = createRedis('redis://127.0.0.1:1', ctx.logger);

    await expect(buildModule({ redis: unreachable }).getUserOctokit(userId)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      status: 503,
    });

    expect(fake.calls.refresh).toBe(0);
    expect(await ctx.db.githubCredential.count()).toBe(1);
    unreachable.disconnect();
  });

  it('treats credentials that cannot be decrypted as lost', async () => {
    const userId = await connectUser();
    const row = await ctx.db.githubCredential.findUniqueOrThrow({ where: { userId } });
    const corrupted = Buffer.from(row.accessTokenEnc);
    corrupted.writeUInt8(corrupted.readUInt8(30) ^ 0xff, 30);
    await ctx.db.githubCredential.update({
      where: { userId },
      data: { accessTokenEnc: new Uint8Array(corrupted) },
    });

    await expect(github.getUserOctokit(userId)).rejects.toMatchObject({
      code: 'GITHUB_REAUTH_REQUIRED',
    });

    expect(await ctx.db.githubCredential.count()).toBe(0);
  });
});

describe('exchangeCode', () => {
  it('rejects a code presented with the wrong PKCE verifier', async () => {
    const url = github.authorizeUrl({
      state: 'state',
      codeChallenge: sha256Base64Url('the-real-verifier'),
      redirectUri: REDIRECT_URI,
    });
    const { code } = fake.approve(url);

    await expect(
      github.exchangeCode({ code, codeVerifier: 'a-guess', redirectUri: REDIRECT_URI }),
    ).rejects.toMatchObject({ name: 'OAuthRejectedError', reason: 'bad_verification_code' });
  });

  it('returns the profile and only encrypted credentials', async () => {
    const codeVerifier = 'another-verifier';
    const url = github.authorizeUrl({
      state: 'state',
      codeChallenge: sha256Base64Url(codeVerifier),
      redirectUri: REDIRECT_URI,
    });
    const { code } = fake.approve(url, {
      id: 9_007_199_254_740,
      login: 'big-id',
      name: null,
      avatar_url: 'javascript:alert(1)',
    });

    const result = await github.exchangeCode({ code, codeVerifier, redirectUri: REDIRECT_URI });

    expect(result.profile).toEqual({
      githubUserId: 9_007_199_254_740n,
      login: 'big-id',
      name: null,
      // Only https avatars are kept.
      avatarUrl: null,
    });
    const serialized = JSON.stringify({
      ...result.credentials,
      accessTokenEnc: Buffer.from(result.credentials.accessTokenEnc).toString('latin1'),
      refreshTokenEnc: Buffer.from(result.credentials.refreshTokenEnc ?? []).toString('latin1'),
    });
    for (const token of fake.issuedTokens) {
      expect(serialized).not.toContain(token);
    }
    expect(Object.keys(result).sort()).toEqual(['credentials', 'profile']);
  });
});
