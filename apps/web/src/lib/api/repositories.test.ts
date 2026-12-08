import type { Repository } from '@codeatlas/shared';
import { AxiosError, AxiosHeaders, type AxiosAdapter, type AxiosResponse } from 'axios';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiClientError, apiClient } from './client';
import { fetchInstallationRepositories, fetchInstallations } from './github';
import {
  connectRepository,
  disconnectRepository,
  fetchRepositories,
  updateRepository,
} from './repositories';

const REPOSITORY: Repository = {
  id: '0193a5c2-7b1e-7c3a-9f00-3f2b8d1e4a55',
  fullName: 'octocat/Hello-World',
  isPrivate: false,
  description: 'My first repository',
  primaryLanguage: 'TypeScript',
  defaultBranch: 'main',
  trackedBranch: 'main',
  status: 'pending',
  indexedCommitSha: null,
  lastIndexedAt: null,
  fileCount: 0,
  symbolCount: 0,
  chunkCount: 0,
  aiProcessingAcknowledged: false,
  htmlUrl: 'https://github.com/octocat/Hello-World',
  createdAt: '2026-12-06T10:00:00.000Z',
  lastPushAt: null,
  accessRevokedAt: null,
  latestRun: null,
};

const INSTALLATION_ID = '0193a5c2-7b1e-7c3a-9f00-000000000001';

interface Recorded {
  method: string | undefined;
  url: string | undefined;
  params: unknown;
  body: unknown;
  header: unknown;
}

const originalAdapter = apiClient.defaults.adapter;

/** Makes the API client answer with the given status and body, recording the request. */
function respondWith(status: number, data: unknown): Recorded[] {
  const requests: Recorded[] = [];
  const adapter: AxiosAdapter = (config) => {
    requests.push({
      method: config.method,
      url: config.url,
      params: config.params as unknown,
      body: typeof config.data === 'string' ? (JSON.parse(config.data) as unknown) : undefined,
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

describe('repositories API', () => {
  it('loads the connected repositories', async () => {
    const requests = respondWith(200, { data: [REPOSITORY] });

    await expect(fetchRepositories()).resolves.toEqual([REPOSITORY]);
    expect(requests[0]).toMatchObject({ method: 'get', url: '/repositories' });
  });

  it('rejects a list that does not match the contract', async () => {
    respondWith(200, { data: [{ ...REPOSITORY, status: 'brand-new-status' }] });

    await expect(fetchRepositories()).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });
  });

  it('connects through an installation, sending the CSRF header', async () => {
    const requests = respondWith(201, { data: REPOSITORY });
    const body = { installationId: INSTALLATION_ID, githubRepoId: 1296269 };

    await expect(connectRepository(body)).resolves.toEqual(REPOSITORY);
    expect(requests).toEqual([
      { method: 'post', url: '/repositories', params: undefined, body, header: 'codeatlas' },
    ]);
  });

  it('connects by address', async () => {
    const requests = respondWith(201, { data: REPOSITORY });

    await connectRepository({ url: 'https://github.com/octocat/Hello-World' });

    expect(requests[0]?.body).toEqual({ url: 'https://github.com/octocat/Hello-World' });
  });

  it('passes the API error through when the repository is already connected', async () => {
    respondWith(409, {
      error: {
        code: 'CONFLICT',
        message: 'This repository is already connected',
        requestId: 'req-1',
      },
    });

    const error: unknown = await connectRepository({ url: 'octocat/Hello-World' }).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({
      code: 'CONFLICT',
      status: 409,
      message: 'This repository is already connected',
    });
  });

  it('updates a repository', async () => {
    const updated = { ...REPOSITORY, aiProcessingAcknowledged: true };
    const requests = respondWith(200, { data: updated });

    await expect(
      updateRepository(REPOSITORY.id, { aiProcessingAcknowledged: true }),
    ).resolves.toEqual(updated);
    expect(requests[0]).toMatchObject({
      method: 'patch',
      url: `/repositories/${REPOSITORY.id}`,
      body: { aiProcessingAcknowledged: true },
    });
  });

  it('disconnects a repository', async () => {
    const requests = respondWith(204, '');

    await expect(disconnectRepository(REPOSITORY.id)).resolves.toBeUndefined();
    expect(requests[0]).toMatchObject({
      method: 'delete',
      url: `/repositories/${REPOSITORY.id}`,
      header: 'codeatlas',
    });
  });
});

describe('GitHub discovery API', () => {
  const installations = {
    installations: [
      {
        id: INSTALLATION_ID,
        githubInstallationId: 60000001,
        accountLogin: 'octocat',
        accountType: 'User',
        repositorySelection: 'selected',
        suspended: false,
        settingsUrl: 'https://github.com/settings/installations/60000001',
      },
    ],
    installUrl: 'https://github.com/apps/codeatlas/installations/new',
  };

  const page = {
    data: [
      {
        githubRepoId: 1296269,
        fullName: 'octocat/Hello-World',
        isPrivate: false,
        description: null,
        defaultBranch: 'main',
        htmlUrl: 'https://github.com/octocat/Hello-World',
        connectedRepositoryId: null,
      },
    ],
    meta: { page: 2, pageSize: 30, totalCount: 31, hasNextPage: false, incomplete: false },
  };

  it('loads the installations and the install link', async () => {
    const requests = respondWith(200, { data: installations });

    await expect(fetchInstallations()).resolves.toEqual(installations);
    expect(requests[0]).toMatchObject({ method: 'get', url: '/github/installations' });
  });

  it('loads a page of an installation’s repositories, with the search text trimmed', async () => {
    const requests = respondWith(200, page);

    await expect(
      fetchInstallationRepositories(INSTALLATION_ID, { q: '  hello ', page: 2 }),
    ).resolves.toEqual(page);
    expect(requests[0]).toMatchObject({
      method: 'get',
      url: `/github/installations/${INSTALLATION_ID}/repositories`,
      params: { page: 2, q: 'hello' },
    });
  });

  it('leaves the search parameter out when there is nothing to search for', async () => {
    const requests = respondWith(200, page);

    await fetchInstallationRepositories(INSTALLATION_ID, { q: '   ', page: 1 });

    expect(requests[0]?.params).toEqual({ page: 1 });
  });

  it('rejects a page that does not match the contract', async () => {
    respondWith(200, { data: page.data });

    await expect(
      fetchInstallationRepositories(INSTALLATION_ID, { q: '', page: 1 }),
    ).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });
  });
});
