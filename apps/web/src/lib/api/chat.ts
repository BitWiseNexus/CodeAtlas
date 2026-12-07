import {
  chatDeltaEventSchema,
  chatDoneEventSchema,
  chatErrorEventSchema,
  chatSessionDetailResponseSchema,
  chatSessionResponseSchema,
  chatSessionsResponseSchema,
  chatSourcesEventSchema,
  type ChatDoneEvent,
  type ChatErrorEvent,
  type ChatMessageBody,
  type ChatSession,
  type ChatSessionDetail,
  type ChatSessionsResponse,
  type ChatSource,
  type CreateChatSessionBody,
} from '@codeatlas/shared';
import {
  API_BASE_URL,
  ApiClientError,
  apiClient,
  CSRF_HEADER,
  errorFromResponse,
  parseResponse,
  unreachableError,
} from './client';
import { repositoryQueryKey } from './repositories';
import { readEventStream } from './sse';

/** Sessions shown per page of the list. */
export const CHAT_SESSIONS_PAGE_SIZE = 25;

/** Everything cached about a repository's chats lives under this key. */
export function chatQueryKey(repositoryId: string) {
  return [...repositoryQueryKey(repositoryId), 'chat'] as const;
}

export function chatSessionsQueryKey(repositoryId: string) {
  return [...chatQueryKey(repositoryId), 'sessions'] as const;
}

export function chatSessionQueryKey(repositoryId: string, sessionId: string) {
  return [...chatQueryKey(repositoryId), 'session', sessionId] as const;
}

function sessionsPath(repositoryId: string): string {
  return `/repositories/${encodeURIComponent(repositoryId)}/chat/sessions`;
}

function sessionPath(repositoryId: string, sessionId: string): string {
  return `${sessionsPath(repositoryId)}/${encodeURIComponent(sessionId)}`;
}

/** A page of the user's sessions of this repository, most recently used first. */
export async function fetchChatSessions(
  repositoryId: string,
  cursor: string | null,
  signal?: AbortSignal,
): Promise<ChatSessionsResponse> {
  const response = await apiClient.get<unknown>(sessionsPath(repositoryId), {
    params: { limit: CHAT_SESSIONS_PAGE_SIZE, ...(cursor === null ? {} : { cursor }) },
    ...(signal ? { signal } : {}),
  });
  return parseResponse(chatSessionsResponseSchema, response);
}

/** One session with all of its messages, oldest first. */
export async function fetchChatSession(
  repositoryId: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ChatSessionDetail> {
  const response = await apiClient.get<unknown>(
    sessionPath(repositoryId, sessionId),
    signal ? { signal } : {},
  );
  return parseResponse(chatSessionDetailResponseSchema, response).data;
}

export async function createChatSession(
  repositoryId: string,
  body: CreateChatSessionBody,
): Promise<ChatSession> {
  const response = await apiClient.post<unknown>(sessionsPath(repositoryId), body);
  return parseResponse(chatSessionResponseSchema, response).data;
}

export async function renameChatSession(
  repositoryId: string,
  sessionId: string,
  title: string,
): Promise<ChatSession> {
  const response = await apiClient.patch<unknown>(sessionPath(repositoryId, sessionId), {
    title,
  });
  return parseResponse(chatSessionResponseSchema, response).data;
}

/** Deletes a session and its messages. */
export async function deleteChatSession(repositoryId: string, sessionId: string): Promise<void> {
  await apiClient.delete(sessionPath(repositoryId, sessionId));
}

/** What the answer stream tells as it goes, before it ends. */
export interface AnswerHandlers {
  /** The sources the answer may cite, once, just before its first piece of text. */
  onSources: (sources: ChatSource[]) => void;
  /** The next piece of the answer as the model wrote it. */
  onDelta: (text: string) => void;
}

/** How an answer that started ended. */
export type AnswerOutcome =
  | { type: 'done'; event: ChatDoneEvent }
  /** It broke off; what was written is stored with status `error`. */
  | { type: 'error'; event: ChatErrorEvent };

function unexpected(): ApiClientError {
  return new ApiClientError(
    'UNEXPECTED_RESPONSE',
    'The API returned an unexpected answer stream. The web app and API may be out of sync.',
  );
}

function parseData<T>(
  schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } },
  data: string,
): T {
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    throw unexpected();
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw unexpected();
  }
  return parsed.data;
}

function isAbort(error: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || (error instanceof DOMException && error.name === 'AbortError');
}

/**
 * Asks a question in a session and follows the answer as it is written.
 *
 * Rejects with an `ApiClientError` when the question is refused before the answer starts
 * (`AI_QUOTA_EXHAUSTED`, `AI_ACK_REQUIRED`, ...): then nothing was stored. Once the answer
 * has started it resolves with how it ended. Aborting `signal` stops the answer; the
 * promise then rejects with the abort, and the server stores what was written so far.
 *
 * `fetch` is used rather than the Axios client because the answer arrives as a stream of
 * server-sent events, which `EventSource` cannot request with a `POST`.
 */
export async function askQuestion(
  repositoryId: string,
  sessionId: string,
  body: ChatMessageBody,
  handlers: AnswerHandlers,
  signal?: AbortSignal,
): Promise<AnswerOutcome> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${sessionPath(repositoryId, sessionId)}/messages`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        ...CSRF_HEADER,
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (isAbort(error, signal)) {
      throw error;
    }
    throw unreachableError();
  }

  if (!response.ok) {
    const json: unknown = await response.json().catch(() => null);
    throw errorFromResponse(response.status, json, response.headers.get('x-request-id'));
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.startsWith('text/event-stream') || response.body === null) {
    await response.body?.cancel();
    throw unexpected();
  }

  try {
    for await (const { event, data } of readEventStream(response.body)) {
      switch (event) {
        case 'sources':
          handlers.onSources(parseData(chatSourcesEventSchema, data));
          break;
        case 'delta':
          handlers.onDelta(parseData(chatDeltaEventSchema, data).text);
          break;
        case 'done':
          return { type: 'done', event: parseData(chatDoneEventSchema, data) };
        case 'error':
          return { type: 'error', event: parseData(chatErrorEventSchema, data) };
        default:
          // An event this version does not know is skipped.
          break;
      }
    }
  } catch (error) {
    if (error instanceof ApiClientError || isAbort(error, signal)) {
      throw error;
    }
    throw new ApiClientError(
      'NETWORK_ERROR',
      'The connection to the CodeAtlas API was lost while the answer was being written.',
    );
  }
  // The stream ended without saying how the answer ended.
  throw new ApiClientError(
    'NETWORK_ERROR',
    'The connection to the CodeAtlas API was lost while the answer was being written.',
  );
}
