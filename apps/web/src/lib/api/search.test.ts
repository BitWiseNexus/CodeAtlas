import type { SearchBody } from '@codeatlas/shared';
import { AxiosError, AxiosHeaders, type AxiosAdapter, type AxiosResponse } from 'axios';
import { afterEach, describe, expect, it } from 'vitest';
import { AI_USAGE, REPOSITORY, SEARCH_RESPONSE } from '../../test/fixtures';
import { apiClient } from './client';
import { codeQueryKey } from './code';
import { aiUsageQueryKey, codeSearchQueryKey, fetchAiUsage, searchCode } from './search';

const ID = REPOSITORY.id;

const BODY: SearchBody = {
  query: 'where are sessions renewed?',
  mode: 'hybrid',
  limit: 20,
  filters: { pathPrefix: 'src/auth', languages: ['TypeScript'], kinds: ['function'] },
};

interface Recorded {
  method: string | undefined;
  url: string | undefined;
  params: unknown;
  body: unknown;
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

describe('search API', () => {
  it('sends the search in the body of a POST, so nothing typed is part of an address', async () => {
    const requests = respondWith(200, SEARCH_RESPONSE);

    await expect(searchCode(ID, BODY)).resolves.toEqual(SEARCH_RESPONSE);

    expect(requests).toEqual([
      { method: 'post', url: `/repositories/${ID}/search`, params: undefined, body: BODY },
    ]);
    expect(requests[0]?.url).not.toContain('sessions');
  });

  it('returns the results together with what the answer says about itself', async () => {
    respondWith(200, {
      data: [],
      meta: { mode: 'hybrid', semantic: 'ack_required', embeddedChunks: 0, totalChunks: 12 },
    });

    const answer = await searchCode(ID, BODY);

    expect(answer.data).toEqual([]);
    expect(answer.meta.semantic).toBe('ack_required');
  });

  it.each([
    [403, 'AI_ACK_REQUIRED'],
    [409, 'REPOSITORY_NOT_READY'],
    [429, 'AI_QUOTA_EXHAUSTED'],
    [502, 'AI_UNAVAILABLE'],
    [404, 'NOT_FOUND'],
  ])('passes the API error through (%i %s)', async (status, code) => {
    respondWith(status, { error: { code, message: 'Said by the API.', requestId: 'req-1' } });

    await expect(searchCode(ID, BODY)).rejects.toMatchObject({
      code,
      status,
      message: 'Said by the API.',
    });
  });

  it('rejects an answer that is not what the API promises', async () => {
    respondWith(200, { data: [{ path: 'src/a.ts' }], meta: {} });

    await expect(searchCode(ID, BODY)).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });
  });

  it('loads the AI usage of the server', async () => {
    const requests = respondWith(200, { data: AI_USAGE });

    await expect(fetchAiUsage()).resolves.toEqual(AI_USAGE);
    expect(requests[0]).toMatchObject({ method: 'get', url: '/usage' });
  });

  it('keeps searches with the rest of what is read from the index, and usage apart', () => {
    expect(codeSearchQueryKey(ID, BODY)).toEqual([...codeQueryKey(ID), 'search', BODY]);
    expect(codeSearchQueryKey(ID, null)).toEqual([...codeQueryKey(ID), 'search', null]);
    expect(aiUsageQueryKey).toEqual(['ai-usage']);
  });
});
