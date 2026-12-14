import { AxiosError, AxiosHeaders, type AxiosAdapter, type AxiosResponse } from 'axios';
import { afterEach, describe, expect, it } from 'vitest';
import { IMPACT, IMPACT_EXPLAINED, REPOSITORY } from '../../test/fixtures';
import { apiClient } from './client';
import { fetchImpact, impactQueryKey } from './impact';
import { repositoryQueryKey } from './repositories';

const ID = REPOSITORY.id;

interface Recorded {
  method: string | undefined;
  url: string | undefined;
  body: unknown;
}

const originalAdapter = apiClient.defaults.adapter;

/** Makes the API client answer every request with this status and body. */
function respond(status: number, data: unknown): Recorded[] {
  const requests: Recorded[] = [];
  const adapter: AxiosAdapter = (config) => {
    requests.push({
      method: config.method,
      url: config.url,
      body: typeof config.data === 'string' ? (JSON.parse(config.data) as unknown) : undefined,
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

describe('impact API', () => {
  it('caches an analysis under the repository, whatever order the files were chosen in', () => {
    const key = impactQueryKey(ID, { paths: ['src/b.ts', 'src/a.ts'], maxDepth: 2 });

    expect(key).toEqual([
      ...repositoryQueryKey(ID),
      'impact',
      { paths: ['src/a.ts', 'src/b.ts'], maxDepth: 2 },
    ]);
    expect(impactQueryKey(ID, { paths: ['src/a.ts', 'src/b.ts'], maxDepth: 2 })).toEqual(key);
    expect(impactQueryKey(ID, { paths: ['src/a.ts', 'src/b.ts'], maxDepth: 3 })).not.toEqual(key);
  });

  it('posts the files and the depth, and asks for no explanation unless told to', async () => {
    const requests = respond(200, { data: IMPACT });

    const impact = await fetchImpact(ID, { paths: ['src/helper.ts'], maxDepth: 3 });

    expect(impact).toEqual(IMPACT);
    expect(requests).toEqual([
      {
        method: 'post',
        url: `/repositories/${ID}/impact`,
        body: { paths: ['src/helper.ts'], maxDepth: 3, explain: false },
      },
    ]);
  });

  it('asks for an explanation on request', async () => {
    const requests = respond(200, { data: IMPACT_EXPLAINED });

    const impact = await fetchImpact(
      ID,
      { paths: ['src/helper.ts'], maxDepth: 2 },
      { explain: true },
    );

    expect(impact.explanation.status).toBe('generated');
    expect(requests[0]?.body).toEqual({ paths: ['src/helper.ts'], maxDepth: 2, explain: true });
  });

  it('passes on a refusal, and refuses an answer it cannot read', async () => {
    respond(409, {
      error: {
        code: 'REPOSITORY_NOT_READY',
        message: 'This repository has not been indexed yet.',
        requestId: 'r1',
      },
    });
    await expect(fetchImpact(ID, { paths: ['a.ts'], maxDepth: 3 })).rejects.toMatchObject({
      code: 'REPOSITORY_NOT_READY',
      status: 409,
    });

    respond(200, { data: { ...IMPACT, affected: [{ file: 'src/service.ts' }] } });
    await expect(fetchImpact(ID, { paths: ['a.ts'], maxDepth: 3 })).rejects.toMatchObject({
      code: 'UNEXPECTED_RESPONSE',
    });
  });
});
