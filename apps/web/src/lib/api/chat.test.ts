import type { ChatSource } from '@codeatlas/shared';
import { AxiosError, AxiosHeaders, type AxiosAdapter, type AxiosResponse } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHAT_SESSION, REPOSITORY } from '../../test/fixtures';
import {
  askQuestion,
  createChatSession,
  deleteChatSession,
  fetchChatSessions,
  renameChatSession,
  type AnswerHandlers,
} from './chat';
import { ApiClientError, apiClient } from './client';

const originalAdapter = apiClient.defaults.adapter;

const ID = REPOSITORY.id;
const SESSION = CHAT_SESSION.id;
const MESSAGE_ID = '0193a5c2-7b1e-7c3a-9f00-0000000000f1';
const CHUNK_ID = '0193a5c2-7b1e-7c3a-9f00-0000000000e1';

const SOURCES: ChatSource[] = [
  { ref: 'S1', chunkId: CHUNK_ID, path: 'src/a.ts', startLine: 1, endLine: 9, symbol: 'split' },
];
const DONE = {
  messageId: MESSAGE_ID,
  citations: [{ ref: 'S1', chunkId: CHUNK_ID, path: 'src/a.ts', startLine: 1, endLine: 9 }],
  grounded: true,
  usage: { inputTokens: 1200, outputTokens: 80 },
};

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** A streamed answer arriving in the given pieces of text. */
function streamResponse(pieces: string[], init: ResponseInit = {}): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const piece of pieces) {
          controller.enqueue(encoder.encode(piece));
        }
        controller.close();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }, ...init },
  );
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'req-header' },
  });
}

function mockFetch(answer: Response | Promise<Response> | (() => Promise<Response>)) {
  const fetchMock = vi.fn<typeof fetch>(() =>
    typeof answer === 'function' ? answer() : Promise.resolve(answer),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function recorder() {
  const sources: ChatSource[][] = [];
  const deltas: string[] = [];
  const handlers: AnswerHandlers = {
    onSources: (value) => sources.push(value),
    onDelta: (text) => deltas.push(text),
  };
  return { sources, deltas, handlers };
}

afterEach(() => {
  vi.unstubAllGlobals();
  apiClient.defaults.adapter = originalAdapter;
});

describe('askQuestion', () => {
  it('posts the question with the CSRF header and follows the answer to its end', async () => {
    const fetchMock = mockFetch(
      streamResponse([
        sse('sources', SOURCES),
        sse('delta', { text: 'It is split ' }),
        // An event cut in two on its way.
        'event: delta\ndata: {"text":"by lines',
        ' [S1]."}\n\n',
        sse('done', DONE),
      ]),
    );
    const { sources, deltas, handlers } = recorder();

    const outcome = await askQuestion(ID, SESSION, { content: 'How is text split?' }, handlers);

    expect(outcome).toEqual({ type: 'done', event: DONE });
    expect(sources).toEqual([SOURCES]);
    expect(deltas).toEqual(['It is split ', 'by lines [S1].']);

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`/api/v1/repositories/${ID}/chat/sessions/${SESSION}/messages`);
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('same-origin');
    expect(init?.headers).toMatchObject({
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      'X-Requested-With': 'codeatlas',
    });
    expect(typeof init?.body).toBe('string');
    expect(JSON.parse(init?.body as string)).toEqual({ content: 'How is text split?' });
  });

  it('resolves with the error event when the answer breaks off', async () => {
    mockFetch(
      streamResponse([
        sse('sources', SOURCES),
        sse('delta', { text: 'Partly' }),
        sse('error', { code: 'AI_UNAVAILABLE', message: 'The AI service broke off.' }),
      ]),
    );
    const { deltas, handlers } = recorder();

    const outcome = await askQuestion(ID, SESSION, { content: 'q' }, handlers);

    expect(outcome).toEqual({
      type: 'error',
      event: { code: 'AI_UNAVAILABLE', message: 'The AI service broke off.' },
    });
    expect(deltas).toEqual(['Partly']);
  });

  it('rejects with the API error when the question is refused before the answer starts', async () => {
    mockFetch(
      jsonResponse(429, {
        error: {
          code: 'AI_QUOTA_EXHAUSTED',
          message: 'The AI quota is used up for now.',
          details: { resetsAt: '2026-12-09T08:00:00.000Z' },
          requestId: 'req-1',
        },
      }),
    );
    const { sources, handlers } = recorder();

    const error = await askQuestion(ID, SESSION, { content: 'q' }, handlers).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({
      code: 'AI_QUOTA_EXHAUSTED',
      status: 429,
      requestId: 'req-1',
      details: { resetsAt: '2026-12-09T08:00:00.000Z' },
    });
    expect(sources).toEqual([]);
  });

  it('reports a proxy error page as the API being unreachable', async () => {
    mockFetch(new Response('<html>Bad gateway</html>', { status: 502 }));

    await expect(
      askQuestion(ID, SESSION, { content: 'q' }, recorder().handlers),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR', status: 502 });
  });

  it('reports a request that got no answer as a network error', async () => {
    mockFetch(() => Promise.reject(new TypeError('Failed to fetch')));

    await expect(
      askQuestion(ID, SESSION, { content: 'q' }, recorder().handlers),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR', status: null });
  });

  it('reports a stream that ends without saying how the answer ended', async () => {
    mockFetch(streamResponse([sse('sources', SOURCES), sse('delta', { text: 'Half' })]));

    await expect(
      askQuestion(ID, SESSION, { content: 'q' }, recorder().handlers),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });

  it('refuses an answer that is not an event stream, or an event it cannot read', async () => {
    mockFetch(jsonResponse(200, { data: 'not a stream' }));
    await expect(
      askQuestion(ID, SESSION, { content: 'q' }, recorder().handlers),
    ).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });

    mockFetch(streamResponse(['event: delta\ndata: {not json\n\n']));
    await expect(
      askQuestion(ID, SESSION, { content: 'q' }, recorder().handlers),
    ).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });

    mockFetch(streamResponse([sse('done', { messageId: 'not-a-uuid' })]));
    await expect(
      askQuestion(ID, SESSION, { content: 'q' }, recorder().handlers),
    ).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });
  });

  it('skips events it does not know', async () => {
    mockFetch(
      streamResponse([sse('sources', SOURCES), sse('progress', { x: 1 }), sse('done', DONE)]),
    );

    await expect(askQuestion(ID, SESSION, { content: 'q' }, recorder().handlers)).resolves.toEqual({
      type: 'done',
      event: DONE,
    });
  });

  it('passes the abort on to the request and rejects with it', async () => {
    const controller = new AbortController();
    const fetchMock = mockFetch(
      () =>
        new Promise<Response>((_resolve, reject) => {
          controller.signal.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        }),
    );

    const asked = askQuestion(
      ID,
      SESSION,
      { content: 'q' },
      recorder().handlers,
      controller.signal,
    );
    controller.abort();

    await expect(asked).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
  });
});

interface Recorded {
  method: string | undefined;
  url: string | undefined;
  params: unknown;
  body: unknown;
}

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

describe('chat sessions API', () => {
  const sessions = `/repositories/${ID}/chat/sessions`;

  it('lists sessions a page at a time, passing the cursor of the previous page', async () => {
    const requests = respondWith(200, { data: [CHAT_SESSION], meta: { nextCursor: null } });

    await fetchChatSessions(ID, null);
    await fetchChatSessions(ID, CHAT_SESSION.id);

    expect(requests.map((request) => [request.method, request.url, request.params])).toEqual([
      ['get', sessions, { limit: 25 }],
      ['get', sessions, { limit: 25, cursor: CHAT_SESSION.id }],
    ]);
  });

  it('creates, renames and deletes sessions', async () => {
    const requests = respondWith(200, { data: CHAT_SESSION });

    await createChatSession(ID, { scope: { pathPrefix: 'src' } });
    await renameChatSession(ID, SESSION, 'Splitting');
    const deletes = respondWith(204, '');
    await deleteChatSession(ID, SESSION);

    expect(requests.map((request) => [request.method, request.url, request.body])).toEqual([
      ['post', sessions, { scope: { pathPrefix: 'src' } }],
      ['patch', `${sessions}/${SESSION}`, { title: 'Splitting' }],
    ]);
    expect(deletes.map((request) => [request.method, request.url])).toEqual([
      ['delete', `${sessions}/${SESSION}`],
    ]);
  });

  it('rejects an answer that does not match the shared schema', async () => {
    respondWith(200, { data: { id: 'x' } });

    await expect(createChatSession(ID, {})).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });
  });
});
