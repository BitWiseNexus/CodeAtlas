import type { ChatMessage, ChatSessionDetail, ChatSource, Repository } from '@codeatlas/shared';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  askQuestion,
  createChatSession,
  deleteChatSession,
  fetchChatSession,
  fetchChatSessions,
  renameChatSession,
  type AnswerHandlers,
  type AnswerOutcome,
} from '../lib/api/chat';
import { ApiClientError } from '../lib/api/client';
import { fetchFileContent, fetchFileTree } from '../lib/api/code';
import { fetchRepository, updateRepository } from '../lib/api/repositories';
import { fetchAiUsage } from '../lib/api/search';
import {
  AI_USAGE,
  CHAT_ANSWER,
  CHAT_QUESTION,
  CHAT_SESSION,
  CHAT_SESSION_DETAIL,
  COMPLETED_RUN,
  FILE_CONTENT,
  GREETER_CITATION,
  REPOSITORY,
  SERVICE_ENTRY,
  SRC_TREE,
} from '../test/fixtures';
import { renderRoutes } from '../test/render';
import { ChatPage } from './ChatPage';

vi.mock('../lib/api/repositories', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/repositories')>()),
  fetchRepository: vi.fn(),
  updateRepository: vi.fn(),
}));
vi.mock('../lib/api/chat', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/chat')>()),
  fetchChatSessions: vi.fn(),
  fetchChatSession: vi.fn(),
  createChatSession: vi.fn(),
  renameChatSession: vi.fn(),
  deleteChatSession: vi.fn(),
  askQuestion: vi.fn(),
}));
vi.mock('../lib/api/code', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/code')>()),
  fetchFileTree: vi.fn(),
  fetchFileContent: vi.fn(),
}));
vi.mock('../lib/api/search', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/search')>()),
  fetchAiUsage: vi.fn(),
}));

const repositoryMock = vi.mocked(fetchRepository);
const updateMock = vi.mocked(updateRepository);
const sessionsMock = vi.mocked(fetchChatSessions);
const sessionMock = vi.mocked(fetchChatSession);
const createMock = vi.mocked(createChatSession);
const renameMock = vi.mocked(renameChatSession);
const deleteMock = vi.mocked(deleteChatSession);
const askMock = vi.mocked(askQuestion);
const treeMock = vi.mocked(fetchFileTree);
const contentMock = vi.mocked(fetchFileContent);
const usageMock = vi.mocked(fetchAiUsage);

const READY: Repository = {
  ...REPOSITORY,
  status: 'ready',
  indexedCommitSha: COMPLETED_RUN.headCommitSha,
  lastIndexedAt: COMPLETED_RUN.finishedAt,
  fileCount: 3,
  symbolCount: 3,
  chunkCount: 12,
  latestRun: COMPLETED_RUN,
};

const CHAT_PATH = `/repos/${REPOSITORY.id}/chat`;
const SESSION_PATH = `${CHAT_PATH}/${CHAT_SESSION.id}`;

const SOURCES: ChatSource[] = [{ ...GREETER_CITATION, symbol: 'Greeter' }];

const FOLLOW_UP: ChatMessage = {
  ...CHAT_QUESTION,
  id: '0193a5c2-7b1e-7c3a-9f00-0000000000d6',
  content: 'Who calls it?',
  createdAt: '2026-12-08T09:01:00.000Z',
};
const FOLLOW_UP_ANSWER: ChatMessage = {
  ...CHAT_ANSWER,
  id: '0193a5c2-7b1e-7c3a-9f00-0000000000d7',
  content: 'It is made by `make` [S1].',
  createdAt: '2026-12-08T09:01:09.000Z',
};

function withMessages(...messages: ChatMessage[]): ChatSessionDetail {
  return { ...CHAT_SESSION_DETAIL, messages: [...CHAT_SESSION_DETAIL.messages, ...messages] };
}

/**
 * Makes the next question wait for the test: it says when the sources arrive, what text
 * follows, and how the answer ends. An abort rejects as a real request would.
 */
function controlledAnswer() {
  const state: {
    handlers?: AnswerHandlers;
    signal?: AbortSignal;
    resolve?: (outcome: AnswerOutcome) => void;
  } = {};
  askMock.mockImplementationOnce(
    (_repositoryId, _sessionId, _body, handlers, signal) =>
      new Promise<AnswerOutcome>((resolve, reject) => {
        state.handlers = handlers;
        state.signal = signal;
        state.resolve = resolve;
        signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      }),
  );
  return {
    sources: (sources = SOURCES) => {
      act(() => {
        state.handlers?.onSources(sources);
      });
    },
    delta: (text: string) => {
      act(() => {
        state.handlers?.onDelta(text);
      });
    },
    finish: (outcome: AnswerOutcome) => {
      state.resolve?.(outcome);
    },
    signal: () => state.signal,
  };
}

const DONE: AnswerOutcome = {
  type: 'done',
  event: {
    messageId: FOLLOW_UP_ANSWER.id,
    citations: [GREETER_CITATION],
    grounded: true,
    usage: { inputTokens: 2400, outputTokens: 60 },
  },
};

beforeEach(() => {
  for (const mock of [
    repositoryMock,
    updateMock,
    sessionsMock,
    sessionMock,
    createMock,
    renameMock,
    deleteMock,
    askMock,
    treeMock,
    contentMock,
    usageMock,
  ]) {
    mock.mockReset();
  }
  repositoryMock.mockResolvedValue(READY);
  sessionsMock.mockResolvedValue({ data: [CHAT_SESSION], meta: { nextCursor: null } });
  sessionMock.mockResolvedValue(CHAT_SESSION_DETAIL);
  treeMock.mockResolvedValue(SRC_TREE);
  contentMock.mockResolvedValue(FILE_CONTENT);
  usageMock.mockResolvedValue(AI_USAGE);
});

function renderPage(path = SESSION_PATH) {
  return renderRoutes(
    [
      { path: '/repos/:repositoryId/chat/:sessionId?', element: <ChatPage /> },
      { path: '/repos/:repositoryId/files', element: <p>The file explorer</p> },
      { path: '/repos/:repositoryId', element: <p>The repository page</p> },
      { path: '/repos', element: <p>The list of repositories</p> },
    ],
    path,
  );
}

async function form() {
  return within(await screen.findByRole('form', { name: 'Ask a question' }));
}

async function type(question: string, scope?: string) {
  const fields = await form();
  fireEvent.change(fields.getByLabelText('Your question'), { target: { value: question } });
  if (scope !== undefined) {
    fireEvent.change(fields.getByLabelText('Only in (directory or file)'), {
      target: { value: scope },
    });
  }
}

async function ask(question: string, scope?: string) {
  await type(question, scope);
  fireEvent.click((await form()).getByRole('button', { name: 'Ask' }));
}

function messages() {
  return within(screen.getByRole('list', { name: 'Messages' }));
}

describe('ChatPage', () => {
  it('brings a chat back from its address, with the list of chats beside it', async () => {
    renderPage();

    expect(
      await screen.findByRole('heading', { name: 'How are people greeted?' }),
    ).toBeInTheDocument();
    expect(sessionMock).toHaveBeenCalledWith(REPOSITORY.id, CHAT_SESSION.id, expect.anything());
    const list = messages();
    expect(list.getByRole('article', { name: 'Question' })).toHaveTextContent(
      'How are people greeted?',
    );
    expect(list.getByRole('article', { name: 'Answer' })).toHaveTextContent(
      'The Greeter class greets people',
    );
    expect(list.getByText('7fd1a60', { exact: false })).toBeInTheDocument();

    const chats = within(screen.getByRole('navigation', { name: 'Chats' }));
    expect(await chats.findByRole('link', { name: /How are people greeted\?/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(chats.getByRole('link', { name: 'New chat' })).toHaveAttribute('href', CHAT_PATH);
    expect(screen.getByRole('link', { name: '← octocat/Hello-World' })).toHaveAttribute(
      'href',
      `/repos/${REPOSITORY.id}`,
    );
  });

  it('shows an answer as it is written, then the stored answer in its place', async () => {
    renderPage();
    await screen.findByRole('heading', { name: 'How are people greeted?' });
    const answer = controlledAnswer();

    await ask('Who calls it?');

    // The question shows at once, and the answer says it is reading.
    expect(await screen.findByText('Reading the code…')).toBeInTheDocument();
    expect(messages().getAllByRole('article', { name: 'Question' })[1]).toHaveTextContent(
      'Who calls it?',
    );
    expect((await form()).getByRole('button', { name: 'Stop' })).toBeInTheDocument();
    expect((await form()).getByLabelText('Your question')).toHaveValue('');
    expect(askMock).toHaveBeenCalledWith(
      REPOSITORY.id,
      CHAT_SESSION.id,
      // The chat's own scope: none is sent.
      { content: 'Who calls it?' },
      expect.anything(),
      expect.any(AbortSignal),
    );

    answer.sources();
    answer.delta('It is made by `make` ');
    const writing = messages().getAllByRole('article', { name: 'Answer' })[1];
    expect(writing).toHaveAttribute('aria-busy', 'true');
    expect(writing).toHaveTextContent('It is made by make');
    expect(within(writing!).queryByRole('button', { name: /^Source S1/ })).toBeNull();

    answer.delta('[S1][S7].');
    // A source that was provided becomes a chip as soon as it is cited; S7 was not provided.
    expect(within(writing!).getByRole('button', { name: /^Source S1/ })).toBeInTheDocument();
    expect(writing).not.toHaveTextContent('S7');
    expect(screen.getByText(/read 1 source/)).toBeInTheDocument();

    sessionMock.mockResolvedValue(withMessages(FOLLOW_UP, FOLLOW_UP_ANSWER));
    answer.finish(DONE);

    await waitFor(() => {
      expect(screen.queryByText(/Writing…/)).toBeNull();
    });
    const answers = messages().getAllByRole('article', { name: 'Answer' });
    expect(answers).toHaveLength(2);
    expect(answers[1]).not.toHaveAttribute('aria-busy');
    expect(answers[1]).toHaveTextContent('It is made by make');
    expect(messages().getAllByRole('article', { name: 'Question' })).toHaveLength(2);
    expect((await form()).getByRole('button', { name: 'Ask' })).toBeInTheDocument();
    // The list of chats and the usage are asked again: the title and quota may have changed.
    expect(sessionsMock.mock.calls.length).toBeGreaterThan(1);
    expect(usageMock.mock.calls.length).toBeGreaterThan(1);
  });

  it('opens the cited lines from a citation, with links to the explorer and GitHub', async () => {
    renderPage();
    const answer = (await screen.findAllByRole('article', { name: 'Answer' }))[0]!;

    fireEvent.click(
      within(answer).getAllByRole('button', { name: 'Source S1: src/service.ts:4–8' })[0]!,
    );

    const preview = within(await screen.findByRole('region', { name: 'Source S1' }));
    expect(treeMock).toHaveBeenCalledWith(REPOSITORY.id, 'src', expect.anything());
    expect(await preview.findByText('export class Greeter {')).toBeInTheDocument();
    expect(preview.getByText('greet(): string {', { exact: false })).toBeInTheDocument();
    // Line 9 is outside the citation.
    expect(preview.queryByText('export function make(): Greeter {')).toBeNull();
    expect(preview.getByRole('link', { name: 'Open in file explorer' })).toHaveAttribute(
      'href',
      `/repos/${REPOSITORY.id}/files?file=${SERVICE_ENTRY.id}&lines=4-8`,
    );
    expect(preview.getByRole('link', { name: 'View on GitHub' })).toHaveAttribute(
      'href',
      `https://github.com/octocat/Hello-World/blob/${CHAT_ANSWER.commitSha ?? ''}/src/service.ts#L4-L8`,
    );
    expect(preview.queryByText(/indexed again/)).toBeNull();

    fireEvent.click(preview.getByRole('link', { name: 'Open in file explorer' }));
    expect(await screen.findByText('The file explorer')).toBeInTheDocument();
  });

  it('says when the cited lines may have moved since the answer', async () => {
    repositoryMock.mockResolvedValue({
      ...READY,
      indexedCommitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
    renderPage();
    const answer = (await screen.findAllByRole('article', { name: 'Answer' }))[0]!;

    fireEvent.click(within(answer).getAllByRole('button', { name: /^Source S1/ })[0]!);

    expect(await screen.findByText(/indexed again after this answer/)).toBeInTheDocument();
  });

  it('marks an answer that cites nothing as not grounded', async () => {
    sessionMock.mockResolvedValue({
      ...CHAT_SESSION_DETAIL,
      messages: [
        CHAT_QUESTION,
        { ...CHAT_ANSWER, content: 'Probably by a factory.', citations: [], grounded: false },
      ],
    });
    renderPage();

    expect(await screen.findByRole('note')).toHaveTextContent(
      'Not grounded in the code: this answer cites no source from the repository',
    );
  });

  it('says when an answer is incomplete', async () => {
    sessionMock.mockResolvedValue({
      ...CHAT_SESSION_DETAIL,
      messages: [CHAT_QUESTION, { ...CHAT_ANSWER, status: 'error' }],
    });
    renderPage();

    expect(await screen.findByText(/This answer is incomplete/)).toBeInTheDocument();
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('explains a used-up quota and puts the question back in the box', async () => {
    askMock.mockRejectedValueOnce(
      new ApiClientError('AI_QUOTA_EXHAUSTED', 'The AI quota is used up for now.', {
        status: 429,
        details: { resetsAt: '2026-12-09T08:00:00.000Z' },
      }),
    );
    renderPage();
    await screen.findByRole('heading', { name: 'How are people greeted?' });

    await ask('Who calls it?');

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /The AI quota for chat is used up until/,
    );
    expect((await form()).getByLabelText('Your question')).toHaveValue('Who calls it?');
    // Nothing was stored, so nothing new is shown.
    expect(messages().getAllByRole('article', { name: 'Question' })).toHaveLength(1);
    expect(await screen.findByText(/AI usage today: 0 of 500 chat requests/)).toBeInTheDocument();
  });

  it('reports an answer that broke off, keeping what was written', async () => {
    renderPage();
    await screen.findByRole('heading', { name: 'How are people greeted?' });
    const answer = controlledAnswer();
    await ask('Who calls it?');
    answer.sources();
    answer.delta('It is made');

    sessionMock.mockResolvedValue(
      withMessages(FOLLOW_UP, { ...FOLLOW_UP_ANSWER, content: 'It is made', status: 'error' }),
    );
    answer.finish({
      type: 'error',
      event: { code: 'AI_UNAVAILABLE', message: 'The AI service stopped answering.' },
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The answer broke off: The AI service stopped answering.',
    );
    expect(await screen.findByText(/This answer is incomplete/)).toBeInTheDocument();
  });

  it('stops an answer being written', async () => {
    renderPage();
    await screen.findByRole('heading', { name: 'How are people greeted?' });
    const answer = controlledAnswer();
    await ask('Who calls it?');
    answer.sources();
    answer.delta('It is');
    sessionMock.mockResolvedValue(
      withMessages(FOLLOW_UP, { ...FOLLOW_UP_ANSWER, content: 'It is', status: 'error' }),
    );

    fireEvent.click((await form()).getByRole('button', { name: 'Stop' }));

    expect(answer.signal()?.aborted).toBe(true);
    expect(await screen.findByText(/This answer is incomplete/)).toBeInTheDocument();
    expect((await form()).getByRole('button', { name: 'Ask' })).toBeInTheDocument();
    // It had started, so the question is stored and is not put back.
    expect((await form()).getByLabelText('Your question')).toHaveValue('');
  });

  it('puts the question back when it is stopped before its answer began', async () => {
    renderPage();
    await screen.findByRole('heading', { name: 'How are people greeted?' });
    controlledAnswer();
    await ask('Who calls it?');

    fireEvent.click((await form()).getByRole('button', { name: 'Stop' }));

    await waitFor(async () => {
      expect((await form()).getByLabelText('Your question')).toHaveValue('Who calls it?');
    });
  });

  it('starts a new chat with the scope typed, then asks the question in it', async () => {
    const created = {
      ...CHAT_SESSION,
      id: '0193a5c2-7b1e-7c3a-9f00-0000000000d9',
      title: 'New chat',
      scope: { pathPrefix: 'src' },
    };
    createMock.mockResolvedValue(created);
    const { location } = renderPage(CHAT_PATH);
    expect(await screen.findByText(/Ask how something works/)).toBeInTheDocument();
    const answer = controlledAnswer();

    await ask('How are people greeted?', '/src/');

    await waitFor(() => {
      expect(location()).toBe(`${CHAT_PATH}/${created.id}`);
    });
    expect(createMock).toHaveBeenCalledWith(REPOSITORY.id, { scope: { pathPrefix: 'src' } });
    expect(askMock).toHaveBeenCalledWith(
      REPOSITORY.id,
      created.id,
      { content: 'How are people greeted?' },
      expect.anything(),
      expect.any(AbortSignal),
    );
    // Known to be empty, so it was not asked for.
    expect(sessionMock).not.toHaveBeenCalled();
    expect(await screen.findByText('Reading the code…')).toBeInTheDocument();
    expect(screen.getByText('Looks only at', { exact: false })).toHaveTextContent('src');

    sessionMock.mockResolvedValue({
      ...created,
      title: 'How are people greeted?',
      messages: [CHAT_QUESTION, CHAT_ANSWER],
    });
    answer.sources();
    answer.finish(DONE);
    expect(
      await screen.findByRole('heading', { name: 'How are people greeted?' }),
    ).toBeInTheDocument();
  });

  it('sends another scope with a question when it differs from the chat’s', async () => {
    renderPage();
    await screen.findByRole('heading', { name: 'How are people greeted?' });
    controlledAnswer();

    await ask('Who calls it?', 'src/service.ts');

    expect(askMock).toHaveBeenCalledWith(
      REPOSITORY.id,
      CHAT_SESSION.id,
      { content: 'Who calls it?', scope: { pathPrefix: 'src/service.ts' } },
      expect.anything(),
      expect.any(AbortSignal),
    );
  });

  it('refuses a scope that is not a path inside the repository', async () => {
    renderPage();
    await screen.findByRole('heading', { name: 'How are people greeted?' });

    await ask('Who calls it?', '../outside');

    expect(await screen.findByRole('alert')).toHaveTextContent(/must be a path inside/);
    expect(askMock).not.toHaveBeenCalled();
  });

  it('asks Enter to send and Shift+Enter to start a new line', async () => {
    renderPage();
    await screen.findByRole('heading', { name: 'How are people greeted?' });
    controlledAnswer();
    await type('Who calls it?');
    const box = (await form()).getByLabelText('Your question');

    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(screen.queryByText('Reading the code…')).toBeNull();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(await screen.findByText('Reading the code…')).toBeInTheDocument();
    expect(askMock).toHaveBeenCalledTimes(1);
  });

  it('asks for agreement before questions about a private repository', async () => {
    const privateRepository = { ...READY, isPrivate: true, aiProcessingAcknowledged: false };
    repositoryMock.mockResolvedValue(privateRepository);
    updateMock.mockResolvedValue({ ...privateRepository, aiProcessingAcknowledged: true });
    renderPage();

    expect(await screen.findByText(/This repository is private/)).toBeInTheDocument();
    expect((await form()).getByLabelText('Your question')).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Review AI processing…' }));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByRole('checkbox'));
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));

    await waitFor(async () => {
      expect((await form()).getByLabelText('Your question')).toBeEnabled();
    });
    expect(updateMock).toHaveBeenCalledWith(REPOSITORY.id, { aiProcessingAcknowledged: true });
  });

  it('renames a chat', async () => {
    renamedReturns('Greeting');
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Rename' }));
    const rename = within(screen.getByRole('form', { name: 'Rename chat' }));

    fireEvent.change(rename.getByLabelText('Title'), { target: { value: '  Greeting ' } });
    sessionMock.mockResolvedValue({ ...CHAT_SESSION_DETAIL, title: 'Greeting' });
    fireEvent.click(rename.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('heading', { name: 'Greeting' })).toBeInTheDocument();
    expect(renameMock).toHaveBeenCalledWith(REPOSITORY.id, CHAT_SESSION.id, 'Greeting');
  });

  it('deletes a chat after asking, and goes to a new one', async () => {
    deleteMock.mockResolvedValue();
    const { location } = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Delete this chat?' }));

    fireEvent.click(dialog.getByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      expect(location()).toBe(CHAT_PATH);
    });
    expect(deleteMock).toHaveBeenCalledWith(REPOSITORY.id, CHAT_SESSION.id);
  });

  it('says when the chat in the address does not exist', async () => {
    sessionMock.mockRejectedValue(
      new ApiClientError('NOT_FOUND', 'Chat session not found', { status: 404 }),
    );
    renderPage();

    expect(await screen.findByText(/This chat was not found/)).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Ask a question' })).toBeNull();
  });

  it('explains that a repository not indexed yet cannot be asked about', async () => {
    repositoryMock.mockResolvedValue(REPOSITORY);
    renderPage(CHAT_PATH);

    expect(await screen.findByText(/has not been indexed yet/)).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Ask a question' })).toBeNull();
    expect(sessionsMock).not.toHaveBeenCalled();
  });
});

function renamedReturns(title: string) {
  renameMock.mockResolvedValue({ ...CHAT_SESSION, title });
}
