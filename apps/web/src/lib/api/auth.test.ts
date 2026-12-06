import { AxiosError, AxiosHeaders, type AxiosAdapter, type AxiosResponse } from 'axios';
import { afterEach, describe, expect, it } from 'vitest';
import { fetchCurrentUser, loginUrl, logout } from './auth';
import { ApiClientError, apiClient } from './client';

const USER = {
  id: '0193a5c2-7b1e-7c3a-9f00-3f2b8d1e4a55',
  login: 'octocat',
  name: 'The Octocat',
  avatarUrl: 'https://avatars.githubusercontent.com/u/583231',
};

const originalAdapter = apiClient.defaults.adapter;

/** Makes the API client answer with the given status and body, recording the request. */
function respondWith(status: number, data: unknown) {
  const requests: { method: string | undefined; url: string | undefined; header: unknown }[] = [];
  const adapter: AxiosAdapter = (config) => {
    requests.push({
      method: config.method,
      url: config.url,
      header: config.headers.get('X-Requested-With'),
    });
    const response: AxiosResponse = {
      status,
      statusText: '',
      data,
      headers: new AxiosHeaders(),
      config,
    };
    return status < 300
      ? Promise.resolve(response)
      : Promise.reject(new AxiosError('failed', 'ERR_BAD_RESPONSE', config, null, response));
  };
  apiClient.defaults.adapter = adapter;
  return requests;
}

afterEach(() => {
  apiClient.defaults.adapter = originalAdapter;
});

describe('fetchCurrentUser', () => {
  it('returns the signed-in user', async () => {
    const requests = respondWith(200, { data: USER });

    await expect(fetchCurrentUser()).resolves.toEqual(USER);
    expect(requests).toEqual([{ method: 'get', url: '/auth/me', header: 'codeatlas' }]);
  });

  it('returns null when nobody is signed in', async () => {
    respondWith(401, {
      error: { code: 'UNAUTHENTICATED', message: 'Sign in to continue', requestId: 'req-1' },
    });

    await expect(fetchCurrentUser()).resolves.toBeNull();
  });

  it('still fails for other errors, including other kinds of 401', async () => {
    respondWith(401, {
      error: { code: 'GITHUB_REAUTH_REQUIRED', message: 'Sign in again', requestId: 'req-2' },
    });
    await expect(fetchCurrentUser()).rejects.toMatchObject({ code: 'GITHUB_REAUTH_REQUIRED' });

    respondWith(503, {
      error: { code: 'SERVICE_UNAVAILABLE', message: 'Sign-in is unavailable', requestId: 'r' },
    });
    await expect(fetchCurrentUser()).rejects.toBeInstanceOf(ApiClientError);
  });

  it('rejects a response that does not match the contract', async () => {
    respondWith(200, { data: { login: 'octocat', accessToken: 'ghu_should-never-be-here' } });

    await expect(fetchCurrentUser()).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });
  });
});

describe('logout', () => {
  it('posts to the logout endpoint with the header the CSRF check requires', async () => {
    const requests = respondWith(204, '');

    await logout();

    expect(requests).toEqual([{ method: 'post', url: '/auth/logout', header: 'codeatlas' }]);
  });
});

describe('loginUrl', () => {
  it('points at the API sign-in endpoint', () => {
    expect(loginUrl()).toBe('/api/v1/auth/github/login');
  });

  it('encodes the page to return to', () => {
    expect(loginUrl('/repos/42?tab=files&q=a b')).toBe(
      '/api/v1/auth/github/login?returnTo=%2Frepos%2F42%3Ftab%3Dfiles%26q%3Da%20b',
    );
  });
});
