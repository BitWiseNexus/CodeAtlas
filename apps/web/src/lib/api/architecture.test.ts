import { artifactSummarySchema } from '@codeatlas/shared';
import { AxiosError, AxiosHeaders, type AxiosAdapter, type AxiosResponse } from 'axios';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ARCHITECTURE_ARTIFACT,
  ARCHITECTURE_DATA,
  ARCHITECTURE_RUN_QUEUED,
  DIRECTORY_GRAPH,
  REPOSITORY,
} from '../../test/fixtures';
import {
  architectureQueryKey,
  fetchLatestArchitectureRun,
  fetchLiveShape,
  fetchStoredDiagram,
  latestArchitectureRunQueryKey,
  liveDiagramQueryKey,
  startArchitectureRun,
  storedDiagramQueryKey,
} from './architecture';
import { apiClient } from './client';
import { repositoryQueryKey } from './repositories';

const ID = REPOSITORY.id;
/** The artifact as the list returns it: without its content and data. */
const SUMMARY = artifactSummarySchema.parse(ARCHITECTURE_ARTIFACT);

interface Recorded {
  method: string | undefined;
  url: string | undefined;
  params: unknown;
  body: unknown;
}

const originalAdapter = apiClient.defaults.adapter;

/** Makes the API client answer each request with what `answer` returns for it. */
function respond(answer: (request: Recorded) => { status: number; data: unknown }): Recorded[] {
  const requests: Recorded[] = [];
  const adapter: AxiosAdapter = (config) => {
    const request: Recorded = {
      method: config.method,
      url: config.url,
      params: config.params as unknown,
      body: typeof config.data === 'string' ? (JSON.parse(config.data) as unknown) : undefined,
    };
    requests.push(request);
    const { status, data } = answer(request);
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

describe('architecture API', () => {
  it('keeps everything it caches under the repository', () => {
    const base = [...repositoryQueryKey(ID), 'architecture'];
    expect(architectureQueryKey(ID)).toEqual(base);
    expect(storedDiagramQueryKey(ID, 'apps/api')).toEqual([...base, 'stored', 'apps/api']);
    expect(liveDiagramQueryKey(ID, '')).toEqual([...base, 'live', '']);
    expect(latestArchitectureRunQueryKey(ID)).toEqual([...base, 'latest-run']);
  });

  it('finds the stored diagram of a directory and loads it with its data', async () => {
    const requests = respond((request) =>
      request.url?.endsWith('/artifacts')
        ? { status: 200, data: { data: [SUMMARY] } }
        : { status: 200, data: { data: ARCHITECTURE_ARTIFACT } },
    );

    const stored = await fetchStoredDiagram(ID, '');

    expect(stored).toEqual({ artifact: ARCHITECTURE_ARTIFACT, data: ARCHITECTURE_DATA });
    expect(requests).toEqual([
      {
        method: 'get',
        url: `/repositories/${ID}/artifacts`,
        // The empty key is sent: it means the whole repository, not every diagram.
        params: { type: 'architecture_diagram', scopeKey: '' },
        body: undefined,
      },
      {
        method: 'get',
        url: `/repositories/${ID}/artifacts/${ARCHITECTURE_ARTIFACT.id}`,
        params: undefined,
        body: undefined,
      },
    ]);
  });

  it('answers null for a directory without a stored diagram, after one request', async () => {
    const requests = respond(() => ({ status: 200, data: { data: [] } }));

    await expect(fetchStoredDiagram(ID, 'apps/api')).resolves.toBeNull();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.params).toEqual({ type: 'architecture_diagram', scopeKey: 'apps/api' });
  });

  it('refuses a stored diagram whose data it cannot read', async () => {
    respond((request) =>
      request.url?.endsWith('/artifacts')
        ? { status: 200, data: { data: [SUMMARY] } }
        : { status: 200, data: { data: { ...ARCHITECTURE_ARTIFACT, data: { nodes: 'none' } } } },
    );

    await expect(fetchStoredDiagram(ID, '')).rejects.toMatchObject({
      code: 'UNEXPECTED_RESPONSE',
      message: 'The CodeAtlas API returned a diagram this page cannot read.',
    });
  });

  it('draws a directory from the graph at the first depth that shows enough directories', async () => {
    const shallow = {
      ...DIRECTORY_GRAPH,
      nodes: [
        { ...DIRECTORY_GRAPH.nodes[0], id: 'apps', path: 'apps' },
        { ...DIRECTORY_GRAPH.nodes[1], id: 'packages', path: 'packages' },
      ],
      edges: [{ source: 'apps', target: 'packages', weight: 19 }],
    };
    const requests = respond((request) => ({
      status: 200,
      data: {
        data: (request.params as { depth: number }).depth === 1 ? shallow : DIRECTORY_GRAPH,
      },
    }));

    const shape = await fetchLiveShape(ID, '');

    expect(requests.map((request) => request.params)).toEqual([
      { level: 'directory', depth: 1 },
      { level: 'directory', depth: 2 },
    ]);
    expect(shape.depth).toBe(2);
    // Sorted by path, whatever order the graph lists them in.
    expect(shape.nodes.map((node) => node.path)).toEqual([
      '',
      'apps/api',
      'apps/web',
      'packages/shared',
    ]);
    expect(shape.edges).toEqual([
      { source: 'apps/api', target: 'packages/shared', weight: 12 },
      { source: 'apps/web', target: 'packages/shared', weight: 7 },
    ]);
    expect(shape.truncated).toBe(false);
  });

  it('asks for the graph of the directory itself, and stops after four depths', async () => {
    const lone = {
      ...DIRECTORY_GRAPH,
      pathPrefix: 'apps/api',
      nodes: [{ ...DIRECTORY_GRAPH.nodes[0], id: 'apps/api', path: 'apps/api' }],
      edges: [],
    };
    const requests = respond(() => ({ status: 200, data: { data: lone } }));

    const shape = await fetchLiveShape(ID, 'apps/api');

    expect(requests.map((request) => request.params)).toEqual(
      [1, 2, 3, 4].map((depth) => ({ level: 'directory', depth, pathPrefix: 'apps/api' })),
    );
    expect(shape).toMatchObject({ depth: 1, edges: [] });
    expect(shape.nodes).toHaveLength(1);
  });

  it('keeps the forty most connected directories and says that some were left out', async () => {
    const many = {
      ...DIRECTORY_GRAPH,
      nodes: Array.from({ length: 45 }, (_, index) => ({
        ...DIRECTORY_GRAPH.nodes[0],
        id: `src/m${index}`,
        path: `src/m${index}`,
      })),
      edges: [
        { source: 'src/m0', target: 'src/m1', weight: 3 },
        { source: 'src/m0', target: 'src/m44', weight: 1 },
      ],
    };
    const requests = respond(() => ({ status: 200, data: { data: many } }));

    const shape = await fetchLiveShape(ID, '');

    expect(requests).toHaveLength(1);
    expect(shape.nodes).toHaveLength(40);
    expect(shape.nodes.some((node) => node.path === 'src/m44')).toBe(false);
    // An import of a directory that was left out is not drawn.
    expect(shape.edges).toEqual([{ source: 'src/m0', target: 'src/m1', weight: 3 }]);
    expect(shape.truncated).toBe(true);
  });

  it('reads the most recent architecture run, or null when there has been none', async () => {
    const requests = respond(() => ({
      status: 200,
      data: { data: [ARCHITECTURE_RUN_QUEUED], meta: { nextCursor: null } },
    }));
    await expect(fetchLatestArchitectureRun(ID)).resolves.toEqual(ARCHITECTURE_RUN_QUEUED);
    expect(requests[0]).toMatchObject({
      url: `/repositories/${ID}/analyses`,
      params: { type: 'architecture', limit: 1 },
    });

    respond(() => ({ status: 200, data: { data: [], meta: { nextCursor: null } } }));
    await expect(fetchLatestArchitectureRun(ID)).resolves.toBeNull();
  });

  it('starts a run of the whole repository without a scope, and of a directory with one', async () => {
    const requests = respond(() => ({ status: 202, data: { data: ARCHITECTURE_RUN_QUEUED } }));

    await expect(startArchitectureRun(ID, '')).resolves.toEqual(ARCHITECTURE_RUN_QUEUED);
    await startArchitectureRun(ID, 'apps/api');

    expect(requests.map((request) => [request.method, request.url, request.body])).toEqual([
      ['post', `/repositories/${ID}/analyses`, { type: 'architecture' }],
      [
        'post',
        `/repositories/${ID}/analyses`,
        { type: 'architecture', scope: { pathPrefix: 'apps/api' } },
      ],
    ]);
  });

  it('passes on the refusal when another diagram is being drawn', async () => {
    respond(() => ({
      status: 409,
      data: {
        error: {
          code: 'CONFLICT',
          message: 'Another analysis of this repository is already running.',
          requestId: 'req-1',
        },
      },
    }));

    await expect(startArchitectureRun(ID, 'apps/web')).rejects.toMatchObject({
      code: 'CONFLICT',
      status: 409,
    });
  });
});
