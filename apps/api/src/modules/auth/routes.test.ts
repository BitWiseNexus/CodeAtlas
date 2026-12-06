import { Writable } from 'node:stream';
import { apiErrorSchema, currentUserResponseSchema } from '@codeatlas/shared';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestContext,
  CSRF_HEADERS,
  resetDatabase,
  resetRedis,
  TEST_ENCRYPTION_KEY,
  type TestContext,
} from '../../../test/context.js';
import {
  createFakeGithub,
  FAKE_CLIENT_SECRET,
  OCTOCAT,
  type FakeGithub,
} from '../../../test/fakeGithub.js';
import { CALLBACK_PATH, LOGIN_PATH, setCookies, signIn } from '../../../test/signIn.js';
import { createLogger } from '../../lib/logger.js';

const WEB = 'http://localhost:5173';
const ME_PATH = '/api/v1/auth/me';
const LOGOUT_PATH = '/api/v1/auth/logout';

let ctx: TestContext;
let github: FakeGithub;
const logLines: string[] = [];

beforeAll(async () => {
  github = createFakeGithub();
  // The real logger (with its redaction) at debug level, captured, so tests can prove
  // that nothing secret is written during a sign-in.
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
  github.failWith(null);
  logLines.length = 0;
});

afterAll(async () => {
  await ctx.close();
});

describe('GET /auth/github/login', () => {
  it('redirects to GitHub with client ID, callback URL, state and a PKCE challenge', async () => {
    const response = await request(ctx.app).get(LOGIN_PATH);

    expect(response.status).toBe(302);
    const url = new URL(response.headers['location'] ?? '');
    expect(`${url.origin}${url.pathname}`).toBe('https://github.com/login/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe(ctx.env.GITHUB_APP_CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(`${WEB}${CALLBACK_PATH}`);
    expect(url.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    // The client secret and the PKCE verifier never go to the browser.
    expect(response.headers['location']).not.toContain(FAKE_CLIENT_SECRET);
    expect(url.searchParams.has('code_verifier')).toBe(false);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('sets a short-lived, HttpOnly pre-login cookie scoped to the sign-in endpoints', async () => {
    const response = await request(ctx.app).get(LOGIN_PATH);

    const cookie = setCookies(response).get('codeatlas_oauth');
    expect(cookie).toMatchObject({
      httpOnly: true,
      sameSite: 'lax',
      path: '/api/v1/auth/github',
      maxAge: 600,
    });
    expect(cookie?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The cookie is not the state: knowing one must not reveal the other.
    const state = new URL(response.headers['location'] ?? '').searchParams.get('state');
    expect(cookie?.value).not.toBe(state);
  });

  it('uses a new state and challenge for every attempt', async () => {
    const first = new URL((await request(ctx.app).get(LOGIN_PATH)).headers['location'] ?? '');
    const second = new URL((await request(ctx.app).get(LOGIN_PATH)).headers['location'] ?? '');

    expect(first.searchParams.get('state')).not.toBe(second.searchParams.get('state'));
    expect(first.searchParams.get('code_challenge')).not.toBe(
      second.searchParams.get('code_challenge'),
    );
  });

  it('keeps the pending attempt in Redis for ten minutes, keyed by a hash of the state', async () => {
    const response = await request(ctx.app).get(LOGIN_PATH);
    const state = new URL(response.headers['location'] ?? '').searchParams.get('state') ?? '';

    const keys = await ctx.redis.keys('oauth:state:*');
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toContain(state);
    const ttl = await ctx.redis.ttl(keys[0] ?? '');
    expect(ttl).toBeGreaterThan(590);
    expect(ttl).toBeLessThanOrEqual(600);
  });

  it('rejects unknown query parameters', async () => {
    const response = await request(ctx.app).get(LOGIN_PATH).query({ redirect_uri: 'http://evil' });

    expect(response.status).toBe(400);
    expect(apiErrorSchema.parse(response.body).error.code).toBe('VALIDATION_ERROR');
  });
});

describe('GET /auth/github/callback', () => {
  it('signs the user in: creates the user, sets the session cookie, redirects to the web app', async () => {
    const { callback } = await signIn(ctx.app, github);

    expect(callback.status).toBe(302);
    expect(callback.headers['location']).toBe(`${WEB}/`);
    expect(callback.headers['cache-control']).toBe('no-store');

    const cookies = setCookies(callback);
    expect(cookies.get('codeatlas_sid')).toMatchObject({
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 7 * 24 * 60 * 60,
    });
    expect(cookies.get('codeatlas_sid')?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookies.get('codeatlas_sid')?.secure).toBeUndefined();
    // The pre-login cookie has done its job and is removed.
    expect(cookies.get('codeatlas_oauth')?.value).toBe('');

    const user = await ctx.db.user.findUniqueOrThrow({ where: { githubUserId: 583_231n } });
    expect(user).toMatchObject({
      login: 'octocat',
      name: 'The Octocat',
      avatarUrl: OCTOCAT.avatar_url,
    });
    expect(user.lastLoginAt).toBeInstanceOf(Date);
  });

  it('stores the GitHub tokens encrypted, never in plaintext', async () => {
    await signIn(ctx.app, github);

    const [accessToken = '', refreshToken = ''] = github.issuedTokens.slice(-2);
    const row = await ctx.db.githubCredential.findFirstOrThrow();

    expect(Buffer.from(row.accessTokenEnc).toString('latin1')).not.toContain(accessToken);
    expect(Buffer.from(row.accessTokenEnc).toString('latin1')).not.toContain('ghu_');
    expect(Buffer.from(row.refreshTokenEnc ?? []).toString('latin1')).not.toContain(refreshToken);
    expect(row.accessTokenEnc.length).toBe(12 + 16 + accessToken.length);
    expect(row.keyVersion).toBe(1);

    // About 8 hours and about 6 months, as GitHub issues them.
    const hours = (row.accessTokenExpiresAt?.getTime() ?? 0) - Date.now();
    const days = (row.refreshTokenExpiresAt?.getTime() ?? 0) - Date.now();
    expect(hours / 3_600_000).toBeCloseTo(8, 1);
    expect(days / 86_400_000).toBeCloseTo(184, 0);

    // Nothing else in the database contains them either.
    const dump = JSON.stringify(
      await ctx.db
        .$queryRaw`SELECT u::text AS row FROM users u UNION ALL SELECT c::text FROM github_credentials c`,
    );
    expect(dump).not.toContain(accessToken);
    expect(dump).not.toContain(refreshToken);
  });

  it('updates the existing user on a later sign-in instead of creating a second one', async () => {
    await signIn(ctx.app, github);
    await signIn(ctx.app, github, {
      user: { ...OCTOCAT, login: 'octocat-renamed', name: null },
    });

    const users = await ctx.db.user.findMany();
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ login: 'octocat-renamed', name: null });
    expect(await ctx.db.githubCredential.count()).toBe(1);
  });

  it('returns to the requested page inside the web app', async () => {
    const { callback } = await signIn(ctx.app, github, { returnTo: '/repos/42?tab=files' });

    expect(callback.headers['location']).toBe(`${WEB}/repos/42?tab=files`);
  });

  it.each([
    'https://evil.example/phish',
    '//evil.example',
    '/\\evil.example',
    '\\\\evil.example',
    'javascript:alert(1)',
    'repos',
    '/api/v1/auth/logout',
    '/ok\r\nSet-Cookie: x=1',
    `/${'a'.repeat(600)}`,
  ])('ignores the unsafe returnTo %j and goes to the home page', async (returnTo) => {
    const { callback } = await signIn(ctx.app, github, { returnTo });

    expect(callback.status).toBe(302);
    expect(callback.headers['location']).toBe(`${WEB}/`);
  });

  it('rejects a callback without state', async () => {
    const agent = request.agent(ctx.app);
    const login = await agent.get(LOGIN_PATH);
    const { code } = github.approve(login.headers['location'] ?? '');
    const before = github.calls.exchange;

    const response = await agent.get(CALLBACK_PATH).query({ code });

    expect(response.status).toBe(302);
    expect(response.headers['location']).toBe(`${WEB}/login?error=invalid_state`);
    expect(setCookies(response).has('codeatlas_sid')).toBe(false);
    expect(github.calls.exchange).toBe(before);
  });

  it('rejects a callback without a code', async () => {
    const agent = request.agent(ctx.app);
    const login = await agent.get(LOGIN_PATH);
    const { state } = github.approve(login.headers['location'] ?? '');

    const response = await agent.get(CALLBACK_PATH).query({ state });

    expect(response.headers['location']).toBe(`${WEB}/login?error=invalid_state`);
    expect(setCookies(response).has('codeatlas_sid')).toBe(false);
  });

  it('rejects a state the server never issued', async () => {
    const agent = request.agent(ctx.app);
    const login = await agent.get(LOGIN_PATH);
    const { code } = github.approve(login.headers['location'] ?? '');
    const before = github.calls.exchange;

    const response = await agent.get(CALLBACK_PATH).query({ code, state: 'A'.repeat(43) });

    expect(response.headers['location']).toBe(`${WEB}/login?error=invalid_state`);
    expect(setCookies(response).has('codeatlas_sid')).toBe(false);
    expect(github.calls.exchange).toBe(before);
    expect(await ctx.db.user.count()).toBe(0);
  });

  it('rejects a state that was already used', async () => {
    const { agent, state, login } = await signIn(ctx.app, github);
    const again = github.approve(login.headers['location'] ?? '');

    const response = await agent.get(CALLBACK_PATH).query({ code: again.code, state });

    expect(response.headers['location']).toBe(`${WEB}/login?error=invalid_state`);
  });

  it('rejects a state that has expired', async () => {
    const agent = request.agent(ctx.app);
    const login = await agent.get(LOGIN_PATH);
    const { code, state } = github.approve(login.headers['location'] ?? '');

    // Ten minutes pass.
    await ctx.redis.del(...(await ctx.redis.keys('oauth:state:*')));
    const response = await agent.get(CALLBACK_PATH).query({ code, state });

    expect(response.headers['location']).toBe(`${WEB}/login?error=invalid_state`);
  });

  it('rejects a callback in a browser that did not start the sign-in', async () => {
    // The attacker starts a sign-in, approves it with their own account, and tricks the
    // victim's browser into opening the callback link.
    const attacker = request.agent(ctx.app);
    const login = await attacker.get(LOGIN_PATH);
    const { code, state } = github.approve(login.headers['location'] ?? '');
    const before = github.calls.exchange;

    const victim = await request(ctx.app).get(CALLBACK_PATH).query({ code, state });

    expect(victim.headers['location']).toBe(`${WEB}/login?error=invalid_state`);
    expect(setCookies(victim).has('codeatlas_sid')).toBe(false);
    expect(github.calls.exchange).toBe(before);

    // The attempt is spent: the attacker cannot finish it afterwards either.
    const retry = await attacker.get(CALLBACK_PATH).query({ code, state });
    expect(retry.headers['location']).toBe(`${WEB}/login?error=invalid_state`);
  });

  it('rejects a pre-login cookie that belongs to a different attempt', async () => {
    const first = request.agent(ctx.app);
    const firstLogin = await first.get(LOGIN_PATH);
    const { code, state } = github.approve(firstLogin.headers['location'] ?? '');

    const second = request.agent(ctx.app);
    await second.get(LOGIN_PATH);
    const response = await second.get(CALLBACK_PATH).query({ code, state });

    expect(response.headers['location']).toBe(`${WEB}/login?error=invalid_state`);
  });

  it('reports a cancelled authorization and forgets the attempt', async () => {
    const agent = request.agent(ctx.app);
    const login = await agent.get(LOGIN_PATH);
    const state = new URL(login.headers['location'] ?? '').searchParams.get('state') ?? '';

    const response = await agent.get(CALLBACK_PATH).query({
      error: 'access_denied',
      error_description: 'The user has denied your application access.',
      state,
    });

    expect(response.headers['location']).toBe(`${WEB}/login?error=access_denied`);
    expect(setCookies(response).has('codeatlas_sid')).toBe(false);
    expect(await ctx.redis.keys('oauth:state:*')).toHaveLength(0);
  });

  it('never reflects text from the callback URL into the redirect', async () => {
    const response = await request(ctx.app).get(CALLBACK_PATH).query({
      error: '<script>alert(1)</script>',
      error_description: 'https://evil.example',
      state: 'x',
    });

    expect(response.headers['location']).toBe(`${WEB}/login?error=login_failed`);
  });

  it('fails cleanly when GitHub rejects the authorization code', async () => {
    const agent = request.agent(ctx.app);
    const login = await agent.get(LOGIN_PATH);
    const { state } = github.approve(login.headers['location'] ?? '');

    const response = await agent.get(CALLBACK_PATH).query({ code: 'not-the-real-code', state });

    expect(response.headers['location']).toBe(`${WEB}/login?error=login_failed`);
    expect(setCookies(response).has('codeatlas_sid')).toBe(false);
    expect(await ctx.db.user.count()).toBe(0);
  });

  it.each(['network', 'server-error'] as const)(
    'reports GitHub being unavailable (%s) without creating anything',
    async (mode) => {
      const agent = request.agent(ctx.app);
      const login = await agent.get(LOGIN_PATH);
      const { code, state } = github.approve(login.headers['location'] ?? '');
      github.failWith(mode);

      const response = await agent.get(CALLBACK_PATH).query({ code, state });

      expect(response.headers['location']).toBe(`${WEB}/login?error=github_unavailable`);
      expect(setCookies(response).has('codeatlas_sid')).toBe(false);
      expect(await ctx.db.user.count()).toBe(0);
      expect(await ctx.redis.keys('session:*')).toHaveLength(0);
    },
  );

  it('replaces an existing session instead of reusing its ID', async () => {
    const first = await signIn(ctx.app, github);
    const second = await signIn(ctx.app, github, { agent: first.agent });

    expect(second.sessionId).not.toBe(first.sessionId);
    // The old ID is dead even if someone else still holds it.
    const stale = await request(ctx.app)
      .get(ME_PATH)
      .set('Cookie', `codeatlas_sid=${first.sessionId}`);
    expect(stale.status).toBe(401);
    expect(await ctx.redis.keys('session:*')).toHaveLength(1);
  });

  it('does not adopt a session ID planted before sign-in', async () => {
    const planted = 'P'.repeat(43);
    const agent = request.agent(ctx.app);
    agent.jar.setCookie(`codeatlas_sid=${planted}; Path=/`, '127.0.0.1', '/');

    const { sessionId } = await signIn(ctx.app, github, { agent });

    expect(sessionId).not.toBe(planted);
    const attacker = await request(ctx.app).get(ME_PATH).set('Cookie', `codeatlas_sid=${planted}`);
    expect(attacker.status).toBe(401);
  });
});

describe('GET /auth/me', () => {
  it('returns 401 without a session', async () => {
    const response = await request(ctx.app).get(ME_PATH);

    expect(response.status).toBe(401);
    expect(apiErrorSchema.parse(response.body).error.code).toBe('UNAUTHENTICATED');
  });

  it('returns the signed-in user and nothing sensitive', async () => {
    const { agent } = await signIn(ctx.app, github);

    const response = await agent.get(ME_PATH);

    expect(response.status).toBe(200);
    const { data } = currentUserResponseSchema.parse(response.body);
    expect(data).toMatchObject({
      login: 'octocat',
      name: 'The Octocat',
      avatarUrl: OCTOCAT.avatar_url,
    });
    // Exactly these four fields: no tokens, no GitHub ID, no timestamps.
    expect(response.body).toEqual({
      data: { id: data.id, login: data.login, name: data.name, avatarUrl: data.avatarUrl },
    });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('renews the session cookie on each authenticated request', async () => {
    const { agent, sessionId } = await signIn(ctx.app, github);

    const response = await agent.get(ME_PATH);

    expect(setCookies(response).get('codeatlas_sid')).toMatchObject({
      value: sessionId,
      maxAge: 7 * 24 * 60 * 60,
      httpOnly: true,
    });
  });

  it('returns 401 and clears the cookie for an unknown or forged session ID', async () => {
    const response = await request(ctx.app)
      .get(ME_PATH)
      .set('Cookie', `codeatlas_sid=${'Z'.repeat(43)}`);

    expect(response.status).toBe(401);
    expect(setCookies(response).get('codeatlas_sid')?.value).toBe('');
  });

  it('returns 401 once the session has expired in Redis', async () => {
    const { agent } = await signIn(ctx.app, github);
    await ctx.redis.del(...(await ctx.redis.keys('session:*')));

    const response = await agent.get(ME_PATH);

    expect(response.status).toBe(401);
  });

  it('ends the session when the user no longer exists', async () => {
    const { agent } = await signIn(ctx.app, github);
    await ctx.db.user.deleteMany();

    const response = await agent.get(ME_PATH);

    expect(response.status).toBe(401);
    expect(setCookies(response).get('codeatlas_sid')?.value).toBe('');
    expect(await ctx.redis.keys('session:*')).toHaveLength(0);
    // Deleting the user also removed the stored tokens.
    expect(await ctx.db.githubCredential.count()).toBe(0);
  });
});

describe('POST /auth/logout', () => {
  it('destroys the session and clears the cookie', async () => {
    const { agent, sessionId } = await signIn(ctx.app, github);

    const response = await agent.post(LOGOUT_PATH).set(CSRF_HEADERS);

    expect(response.status).toBe(204);
    const cookie = setCookies(response).get('codeatlas_sid');
    expect(cookie?.value).toBe('');
    expect(response.headers['set-cookie']).toHaveLength(1);
    expect(await ctx.redis.keys('session:*')).toHaveLength(0);

    // The agent dropped the cookie, and a copy of the old ID no longer works either.
    expect((await agent.get(ME_PATH)).status).toBe(401);
    const replay = await request(ctx.app).get(ME_PATH).set('Cookie', `codeatlas_sid=${sessionId}`);
    expect(replay.status).toBe(401);
  });

  it('requires a session', async () => {
    const response = await request(ctx.app).post(LOGOUT_PATH).set(CSRF_HEADERS);

    expect(response.status).toBe(401);
  });

  it('cannot be triggered by another site', async () => {
    const { agent } = await signIn(ctx.app, github);

    const forged = await agent
      .post(LOGOUT_PATH)
      .set('Origin', 'http://evil.example')
      .set('X-Requested-With', 'codeatlas');

    expect(forged.status).toBe(403);
    expect(apiErrorSchema.parse(forged.body).error.code).toBe('CSRF_REJECTED');
    expect((await agent.get(ME_PATH)).status).toBe(200);
  });

  it('keeps the stored GitHub credentials, so only the browser session ends', async () => {
    const { agent } = await signIn(ctx.app, github);

    await agent.post(LOGOUT_PATH).set(CSRF_HEADERS);

    expect(await ctx.db.githubCredential.count()).toBe(1);
  });
});

describe('secrets during sign-in', () => {
  it('never writes tokens, codes, state, cookies or keys to the log', async () => {
    const { agent, code, state, sessionId, login } = await signIn(ctx.app, github);
    await agent.get(ME_PATH);
    await agent.post(LOGOUT_PATH).set(CSRF_HEADERS);

    const output = logLines.join('');
    const binding = setCookies(login).get('codeatlas_oauth')?.value ?? '';
    const challenge =
      new URL(login.headers['location'] ?? '').searchParams.get('code_challenge') ?? '';

    expect(output).toMatch(/user signed in/);
    expect(github.issuedTokens.length).toBeGreaterThan(0);
    for (const secret of [
      ...github.issuedTokens,
      code,
      state,
      sessionId,
      binding,
      challenge,
      FAKE_CLIENT_SECRET,
      TEST_ENCRYPTION_KEY,
    ]) {
      expect(secret).not.toBe('');
      expect(output).not.toContain(secret);
    }
    expect(output).not.toMatch(/gh[ur]_/);
  });

  it('never returns tokens to the browser', async () => {
    const { agent, login, callback } = await signIn(ctx.app, github);
    const me = await agent.get(ME_PATH);

    const sent = JSON.stringify([
      login.headers,
      login.text,
      callback.headers,
      callback.text,
      me.headers,
      me.body,
    ]);

    for (const token of github.issuedTokens) {
      expect(sent).not.toContain(token);
    }
    expect(sent).not.toContain(FAKE_CLIENT_SECRET);
  });
});

describe('rate limiting of authentication', () => {
  it('limits sign-in attempts per client address', async () => {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 21; attempt += 1) {
      statuses.push((await request(ctx.app).get(LOGIN_PATH)).status);
    }

    expect(statuses.slice(0, 20).every((status) => status === 302)).toBe(true);
    expect(statuses[20]).toBe(429);
  });

  it('counts a signed-in user separately from anonymous requests on the same address', async () => {
    const { agent } = await signIn(ctx.app, github);
    const session = await agent.get(ME_PATH);
    const anonymous = await request(ctx.app).get('/api/v1/does-not-exist');

    const keys = await ctx.redis.keys('ratelimit:global:*');
    const user = await ctx.db.user.findFirstOrThrow();

    expect(keys).toContain(`ratelimit:global:user:${user.id}`);
    expect(keys.some((key) => key.startsWith('ratelimit:global:ip:'))).toBe(true);
    // The user's own budget has only been charged for their own request.
    expect(session.headers['ratelimit-remaining']).toBe('299');
    expect(Number(anonymous.headers['ratelimit-remaining'])).toBeLessThan(299);
  });
});
