import { AxiosError, AxiosHeaders, type AxiosAdapter, type AxiosResponse } from 'axios';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FILE_CONTENT,
  FILE_DEPENDENCIES,
  FILE_DEPENDENTS,
  FILE_DETAIL,
  GREETER_DETAIL,
  GREETER_MATCH,
  REPOSITORY,
  ROOT_TREE,
} from '../../test/fixtures';
import { apiClient } from './client';
import {
  codeQueryKey,
  fetchFile,
  fetchFileContent,
  fetchFileDependencies,
  fetchFileDependents,
  fetchFileTree,
  fetchSymbol,
  fileContentQueryKey,
  fileDependenciesQueryKey,
  fileDependentsQueryKey,
  fileQueryKey,
  fileTreeQueryKey,
  searchSymbols,
  symbolQueryKey,
  symbolSearchQueryKey,
} from './code';
import { repositoryQueryKey } from './repositories';

const ID = REPOSITORY.id;

interface Recorded {
  method: string | undefined;
  url: string | undefined;
  params: unknown;
}

const originalAdapter = apiClient.defaults.adapter;

/** Makes the API client answer with the given status and body, recording the request. */
function respondWith(status: number, data: unknown): Recorded[] {
  const requests: Recorded[] = [];
  const adapter: AxiosAdapter = (config) => {
    requests.push({ method: config.method, url: config.url, params: config.params as unknown });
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

describe('code API', () => {
  it('loads the root of the file tree without a path', async () => {
    const requests = respondWith(200, { data: ROOT_TREE });

    await expect(fetchFileTree(ID, '')).resolves.toEqual(ROOT_TREE);
    expect(requests).toEqual([
      { method: 'get', url: `/repositories/${ID}/files`, params: undefined },
    ]);
  });

  it('loads one directory by its path', async () => {
    const requests = respondWith(200, { data: { path: 'src/a b', entries: [] } });

    await fetchFileTree(ID, 'src/a b');

    // Sent as a parameter, so the HTTP client encodes it.
    expect(requests[0]).toMatchObject({
      url: `/repositories/${ID}/files`,
      params: { path: 'src/a b' },
    });
  });

  it('loads a file with its outline and chunk ranges', async () => {
    const requests = respondWith(200, { data: FILE_DETAIL });

    await expect(fetchFile(ID, FILE_DETAIL.id)).resolves.toEqual(FILE_DETAIL);
    expect(requests[0]?.url).toBe(`/repositories/${ID}/files/${FILE_DETAIL.id}`);
  });

  it('loads the content of a file', async () => {
    const requests = respondWith(200, { data: FILE_CONTENT });

    await expect(fetchFileContent(ID, FILE_DETAIL.id)).resolves.toEqual(FILE_CONTENT);
    expect(requests[0]?.url).toBe(`/repositories/${ID}/files/${FILE_DETAIL.id}/content`);
  });

  it('passes the API error through for a file whose content is not indexed', async () => {
    respondWith(422, {
      error: {
        code: 'UNSUPPORTED',
        message: 'This file is listed but its content is not indexed.',
        requestId: 'req-1',
      },
    });

    await expect(fetchFileContent(ID, FILE_DETAIL.id)).rejects.toMatchObject({
      code: 'UNSUPPORTED',
      status: 422,
    });
  });

  it('searches symbols by name with a limit', async () => {
    const requests = respondWith(200, { data: [GREETER_MATCH] });

    await expect(searchSymbols(ID, 'greet')).resolves.toEqual([GREETER_MATCH]);
    expect(requests).toEqual([
      { method: 'get', url: `/repositories/${ID}/symbols`, params: { q: 'greet', limit: 20 } },
    ]);
  });

  it('loads one symbol', async () => {
    const requests = respondWith(200, { data: GREETER_DETAIL });

    await expect(fetchSymbol(ID, GREETER_DETAIL.id)).resolves.toEqual(GREETER_DETAIL);
    expect(requests[0]?.url).toBe(`/repositories/${ID}/symbols/${GREETER_DETAIL.id}`);
  });

  it('loads what a file imports and what imports it', async () => {
    let requests = respondWith(200, { data: FILE_DEPENDENCIES });
    await expect(fetchFileDependencies(ID, FILE_DETAIL.id)).resolves.toEqual(FILE_DEPENDENCIES);
    expect(requests[0]).toMatchObject({
      method: 'get',
      url: `/repositories/${ID}/files/${FILE_DETAIL.id}/dependencies`,
    });

    requests = respondWith(200, { data: FILE_DEPENDENTS });
    await expect(fetchFileDependents(ID, FILE_DETAIL.id)).resolves.toEqual(FILE_DEPENDENTS);
    expect(requests[0]?.url).toBe(`/repositories/${ID}/files/${FILE_DETAIL.id}/dependents`);
    // Only direct importers are asked for: the default depth.
    expect(requests[0]?.params).toBeUndefined();

    respondWith(200, { data: { ...FILE_DEPENDENTS, files: [{ file: 'src/main.ts' }] } });
    await expect(fetchFileDependents(ID, FILE_DETAIL.id)).rejects.toMatchObject({
      code: 'UNEXPECTED_RESPONSE',
    });
    respondWith(200, { data: { ...GREETER_DETAIL, callers: [{ kind: 'whisper' }] } });
    await expect(fetchSymbol(ID, GREETER_DETAIL.id)).rejects.toMatchObject({
      code: 'UNEXPECTED_RESPONSE',
    });
  });

  it('rejects answers that do not match the contract', async () => {
    respondWith(200, { data: { ...FILE_DETAIL, parseStatus: 'exploded' } });
    await expect(fetchFile(ID, FILE_DETAIL.id)).rejects.toMatchObject({
      code: 'UNEXPECTED_RESPONSE',
    });

    respondWith(200, { data: { path: '', entries: [{ type: 'socket', name: 'x' }] } });
    await expect(fetchFileTree(ID, '')).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });

    respondWith(200, { data: [{ ...GREETER_MATCH, kind: 'gadget' }] });
    await expect(searchSymbols(ID, 'greet')).rejects.toMatchObject({
      code: 'UNEXPECTED_RESPONSE',
    });
  });

  it('keeps everything read from the index under the repository’s cache key', () => {
    expect(codeQueryKey(ID).slice(0, 2)).toEqual(repositoryQueryKey(ID));
    for (const key of [
      fileTreeQueryKey(ID, 'src'),
      fileQueryKey(ID, 'f'),
      fileContentQueryKey(ID, 'f'),
      fileDependenciesQueryKey(ID, 'f'),
      fileDependentsQueryKey(ID, 'f'),
      symbolSearchQueryKey(ID, 'greet'),
      symbolQueryKey(ID, 's'),
    ]) {
      expect(key.slice(0, 3)).toEqual(codeQueryKey(ID));
    }
    expect(fileTreeQueryKey(ID, 'src')).not.toEqual(fileTreeQueryKey(ID, ''));
  });
});
