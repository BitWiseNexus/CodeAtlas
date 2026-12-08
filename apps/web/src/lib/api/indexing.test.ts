import { AxiosError, AxiosHeaders, type AxiosAdapter, type AxiosResponse } from 'axios';
import { afterEach, describe, expect, it } from 'vitest';
import { COMPLETED_DETAIL, COMPLETED_RUN, QUEUED_RUN, REPOSITORY } from '../../test/fixtures';
import { apiClient } from './client';
import {
  fetchIndexRun,
  fetchIndexRuns,
  indexRunQueryKey,
  indexRunsQueryKey,
  startIndexRun,
} from './indexing';
import { fetchRepository, repositoryQueryKey } from './repositories';

const ID = REPOSITORY.id;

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

describe('indexing API', () => {
  it('loads one repository with its latest run', async () => {
    const repository = { ...REPOSITORY, latestRun: QUEUED_RUN };
    const requests = respondWith(200, { data: repository });

    await expect(fetchRepository(ID)).resolves.toEqual(repository);
    expect(requests[0]).toMatchObject({ method: 'get', url: `/repositories/${ID}` });
  });

  it('loads the recent runs of a repository', async () => {
    const requests = respondWith(200, {
      data: [COMPLETED_RUN, QUEUED_RUN],
      meta: { nextCursor: null },
    });

    await expect(fetchIndexRuns(ID)).resolves.toEqual([COMPLETED_RUN, QUEUED_RUN]);
    expect(requests[0]).toMatchObject({
      method: 'get',
      url: `/repositories/${ID}/index-runs`,
      params: { limit: 10 },
    });
  });

  it('loads one run with its file summary', async () => {
    const requests = respondWith(200, { data: COMPLETED_DETAIL });

    await expect(fetchIndexRun(ID, COMPLETED_RUN.id)).resolves.toEqual(COMPLETED_DETAIL);
    expect(requests[0]?.url).toBe(`/repositories/${ID}/index-runs/${COMPLETED_RUN.id}`);
  });

  it('starts a full run, sending the CSRF header', async () => {
    const requests = respondWith(202, { data: QUEUED_RUN });

    await expect(startIndexRun(ID)).resolves.toEqual(QUEUED_RUN);
    expect(requests).toEqual([
      {
        method: 'post',
        url: `/repositories/${ID}/index-runs`,
        params: undefined,
        body: { mode: 'full' },
        header: 'codeatlas',
      },
    ]);
  });

  it('asks for an incremental run when told to', async () => {
    const requests = respondWith(202, { data: { ...QUEUED_RUN, type: 'incremental' } });

    await expect(startIndexRun(ID, 'incremental')).resolves.toMatchObject({
      type: 'incremental',
    });
    expect(requests[0]?.body).toEqual({ mode: 'incremental' });
  });

  it('accepts the run already under way, which the API answers with 200', async () => {
    respondWith(200, { data: { ...QUEUED_RUN, status: 'running', stage: 'fetching' } });

    await expect(startIndexRun(ID)).resolves.toMatchObject({ status: 'running' });
  });

  it('passes the API error through when access was revoked', async () => {
    respondWith(403, {
      error: {
        code: 'REPOSITORY_ACCESS_REVOKED',
        message: 'GitHub access to this repository was revoked',
        requestId: 'req-1',
      },
    });

    await expect(startIndexRun(ID)).rejects.toMatchObject({
      code: 'REPOSITORY_ACCESS_REVOKED',
      status: 403,
    });
  });

  it('rejects a run that does not match the contract', async () => {
    respondWith(200, { data: { ...COMPLETED_DETAIL, status: 'exploded' } });

    await expect(fetchIndexRun(ID, COMPLETED_RUN.id)).rejects.toMatchObject({
      code: 'UNEXPECTED_RESPONSE',
    });
  });

  it('keeps everything about a repository under one cache key', () => {
    expect(indexRunsQueryKey(ID).slice(0, 2)).toEqual(repositoryQueryKey(ID));
    expect(indexRunQueryKey(ID, 'run').slice(0, 3)).toEqual(indexRunsQueryKey(ID));
  });
});
