import { createHash, randomBytes } from 'node:crypto';

export const FAKE_CLIENT_ID = 'Iv23liFakeClientId';
export const FAKE_CLIENT_SECRET = 'fake-client-secret-0123456789abcdef';

export interface FakeGithubUser {
  id: number;
  login: string;
  name: string | null;
  avatar_url: string;
}

export const OCTOCAT: FakeGithubUser = {
  id: 583_231,
  login: 'octocat',
  name: 'The Octocat',
  avatar_url: 'https://avatars.githubusercontent.com/u/583231?v=4',
};

interface PendingCode {
  user: FakeGithubUser;
  codeChallenge: string;
  redirectUri: string;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

/**
 * An in-memory stand-in for the parts of GitHub the sign-in flow talks to: the OAuth token
 * endpoint (code exchange with PKCE, single-use refresh tokens) and `GET /user`.
 *
 * It enforces what GitHub enforces, so a flow that passes here would not be rejected by
 * the real service for a reason these tests could have caught.
 */
export function createFakeGithub() {
  const codes = new Map<string, PendingCode>();
  const accessTokens = new Map<string, FakeGithubUser>();
  const refreshTokens = new Map<string, FakeGithubUser>();
  let failure: 'network' | 'server-error' | null = null;
  let tokenDelayMs = 0;

  const calls = { exchange: 0, refresh: 0, user: 0 };
  /** Every token ever issued, so tests can assert none of them leaked. */
  const issuedTokens: string[] = [];

  function issue(user: FakeGithubUser) {
    const accessToken = `ghu_${randomBytes(18).toString('hex')}`;
    const refreshToken = `ghr_${randomBytes(38).toString('hex')}`;
    accessTokens.set(accessToken, user);
    refreshTokens.set(refreshToken, user);
    issuedTokens.push(accessToken, refreshToken);
    return {
      access_token: accessToken,
      expires_in: 28_800,
      refresh_token: refreshToken,
      refresh_token_expires_in: 15_897_600,
      scope: '',
      token_type: 'bearer',
    };
  }

  async function handleToken(init: RequestInit | undefined): Promise<Response> {
    if (tokenDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, tokenDelayMs));
    }
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
      string,
      string | undefined
    >;

    if (body['client_id'] !== FAKE_CLIENT_ID || body['client_secret'] !== FAKE_CLIENT_SECRET) {
      return json(200, { error: 'incorrect_client_credentials' });
    }

    if (body['grant_type'] === 'refresh_token') {
      calls.refresh += 1;
      const token = body['refresh_token'] ?? '';
      const user = refreshTokens.get(token);
      if (!user) {
        return json(200, { error: 'bad_refresh_token' });
      }
      // Single use: the refresh token and the access tokens it belonged to stop working.
      refreshTokens.delete(token);
      for (const [accessToken, owner] of accessTokens) {
        if (owner === user) {
          accessTokens.delete(accessToken);
        }
      }
      return json(200, issue(user));
    }

    calls.exchange += 1;
    const code = body['code'] ?? '';
    const pending = codes.get(code);
    codes.delete(code);
    if (!pending) {
      return json(200, { error: 'bad_verification_code' });
    }
    if (body['redirect_uri'] !== pending.redirectUri) {
      return json(200, { error: 'redirect_uri_mismatch' });
    }
    const challenge = createHash('sha256')
      .update(body['code_verifier'] ?? '')
      .digest('base64url');
    if (challenge !== pending.codeChallenge) {
      return json(200, { error: 'bad_verification_code' });
    }
    return json(200, issue(pending.user));
  }

  function handleUser(request: Request): Response {
    calls.user += 1;
    const authorization = request.headers.get('authorization') ?? '';
    const user = accessTokens.get(authorization.replace(/^(token|bearer)\s+/i, ''));
    if (!user) {
      return json(401, { message: 'Bad credentials' });
    }
    return json(200, user);
  }

  const fakeFetch: typeof fetch = async (input, init) => {
    if (failure === 'network') {
      throw new TypeError('fetch failed');
    }
    if (failure === 'server-error') {
      return new Response('<html>Unicorn!</html>', { status: 503 });
    }

    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.href === 'https://github.com/login/oauth/access_token' && request.method === 'POST') {
      return handleToken(init);
    }
    if (url.href === 'https://api.github.com/user' && request.method === 'GET') {
      return handleUser(request);
    }
    return json(404, { message: `Not Found (fake GitHub has no ${request.method} ${url.href})` });
  };

  return {
    fetch: fakeFetch,
    calls,
    issuedTokens,

    /**
     * Plays the user approving the app on GitHub's authorization page. Takes the URL the
     * API redirected to and returns the callback parameters GitHub would send back.
     */
    approve(authorizeUrl: string, user: FakeGithubUser = OCTOCAT): { code: string; state: string } {
      const url = new URL(authorizeUrl);
      if (url.origin + url.pathname !== 'https://github.com/login/oauth/authorize') {
        throw new Error(`Not a GitHub authorization URL: ${url.origin}${url.pathname}`);
      }
      const params = url.searchParams;
      if (params.get('client_id') !== FAKE_CLIENT_ID) {
        throw new Error('Authorization request has the wrong client_id');
      }
      if (params.get('code_challenge_method') !== 'S256') {
        throw new Error('Authorization request must use PKCE with S256');
      }

      const code = randomBytes(10).toString('hex');
      codes.set(code, {
        user,
        codeChallenge: params.get('code_challenge') ?? '',
        redirectUri: params.get('redirect_uri') ?? '',
      });
      return { code, state: params.get('state') ?? '' };
    },

    /** Makes every request fail until called again with `null`. */
    failWith(mode: 'network' | 'server-error' | null): void {
      failure = mode;
    },

    /** Slows the token endpoint down, to widen the window for concurrent refreshes. */
    delayTokenRequests(ms: number): void {
      tokenDelayMs = ms;
    },

    /** Whether GitHub would still accept this access token. */
    acceptsAccessToken(token: string): boolean {
      return accessTokens.has(token);
    },
  };
}

export type FakeGithub = ReturnType<typeof createFakeGithub>;
