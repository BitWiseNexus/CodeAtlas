import type { Repository, SearchBody, SearchResponse } from '@codeatlas/shared';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../lib/api/client';
import { fetchRepository } from '../lib/api/repositories';
import { fetchAiUsage, searchCode } from '../lib/api/search';
import {
  AI_USAGE,
  COMPLETED_RUN,
  GREETER_RESULT,
  README_RESULT,
  REPOSITORY,
  SEARCH_RESPONSE,
} from '../test/fixtures';
import { renderRoutes } from '../test/render';
import { SearchPage } from './SearchPage';

vi.mock('../lib/api/repositories', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/repositories')>()),
  fetchRepository: vi.fn(),
}));
vi.mock('../lib/api/search', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/search')>()),
  searchCode: vi.fn(),
  fetchAiUsage: vi.fn(),
}));

const fetchRepositoryMock = vi.mocked(fetchRepository);
const searchMock = vi.mocked(searchCode);
const usageMock = vi.mocked(fetchAiUsage);

const READY: Repository = {
  ...REPOSITORY,
  status: 'ready',
  indexedCommitSha: COMPLETED_RUN.headCommitSha,
  lastIndexedAt: COMPLETED_RUN.finishedAt,
  fileCount: 3,
  symbolCount: 3,
  chunkCount: 1234,
  latestRun: COMPLETED_RUN,
};

const SEARCH_PATH = `/repos/${REPOSITORY.id}/search`;

const BODY: SearchBody = {
  query: 'who greets people',
  mode: 'hybrid',
  limit: 20,
  filters: { pathPrefix: '', languages: [], kinds: [] },
};

function answer(
  semantic: SearchResponse['meta']['semantic'],
  data = SEARCH_RESPONSE.data,
): SearchResponse {
  return { data, meta: { mode: 'hybrid', semantic, embeddedChunks: 120, totalChunks: 1234 } };
}

beforeEach(() => {
  fetchRepositoryMock.mockReset();
  searchMock.mockReset();
  usageMock.mockReset();
  fetchRepositoryMock.mockResolvedValue(READY);
  searchMock.mockResolvedValue(SEARCH_RESPONSE);
  usageMock.mockResolvedValue(AI_USAGE);
});

function renderPage(state?: unknown) {
  return renderRoutes(
    [
      { path: '/repos/:repositoryId/search', element: <SearchPage /> },
      { path: '/repos/:repositoryId/files', element: <p>The file explorer</p> },
      { path: '/repos/:repositoryId', element: <p>The repository page</p> },
      { path: '/repos', element: <p>The list of repositories</p> },
    ],
    SEARCH_PATH,
    state,
  );
}

async function form() {
  return within(await screen.findByRole('search', { name: 'Code' }));
}

/** Types a question and presses Search. */
async function ask(text: string) {
  const fields = await form();
  fireEvent.change(fields.getByLabelText('What are you looking for?'), {
    target: { value: text },
  });
  fireEvent.click(fields.getByRole('button', { name: 'Search' }));
}

/** The body of the request the nth search sent. */
function sent(call = 0): SearchBody | undefined {
  return searchMock.mock.calls[call]?.[1];
}

describe('SearchPage', () => {
  it('offers a search of the repository and asks for nothing until something is typed', async () => {
    renderPage();

    expect(await screen.findByRole('heading', { name: 'Search' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '← octocat/Hello-World' })).toHaveAttribute(
      'href',
      `/repos/${REPOSITORY.id}`,
    );
    const fields = await form();
    expect(fields.getByLabelText('What are you looking for?')).toHaveValue('');
    expect(fields.getByLabelText('Search by')).toHaveValue('hybrid');
    expect(fields.getByRole('button', { name: 'Search' })).toBeDisabled();
    expect(screen.getByText(/Ask in your own words/)).toBeInTheDocument();
    expect(searchMock).not.toHaveBeenCalled();
  });

  it('shows what a search finds, each result linking into the file explorer', async () => {
    renderPage();

    await ask('who greets people');

    const list = await screen.findByRole('list', { name: 'Search results' });
    expect(screen.getByRole('heading', { name: '2 results' })).toBeInTheDocument();
    expect(searchMock.mock.calls[0]?.[0]).toBe(REPOSITORY.id);
    expect(sent()).toEqual(BODY);

    const [first, second] = within(list).getAllByRole('article');
    if (first === undefined || second === undefined) {
      throw new Error('Expected two results');
    }
    // A result inside a symbol opens the file with that symbol selected.
    expect(within(first).getByRole('link', { name: 'src/service.ts' })).toHaveAttribute(
      'href',
      `/repos/${REPOSITORY.id}/files?file=${GREETER_RESULT.fileId}&symbol=${GREETER_RESULT.symbol?.id ?? ''}`,
    );
    expect(within(first).getByText('lines 3–9')).toBeInTheDocument();
    expect(within(first).getByText('Greeter')).toBeInTheDocument();
    expect(
      within(within(first).getByRole('list', { name: 'Found by' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Meaning', 'Words']);
    expect(first).toHaveTextContent('5 greet(): string {');

    // One outside any symbol opens the file.
    expect(within(second).getByRole('link', { name: 'README.md' })).toHaveAttribute(
      'href',
      `/repos/${REPOSITORY.id}/files?file=${README_RESULT.fileId}`,
    );
    expect(
      within(within(second).getByRole('list', { name: 'Found by' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Words']);
    // Everything was found by meaning as well, so there is nothing to explain.
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  it('shows code as text, never as markup', async () => {
    renderPage();

    await ask('who greets people');

    await screen.findByRole('list', { name: 'Search results' });
    expect(screen.getByText(/<img src=x onerror=alert\(1\)> greets people/)).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
  });

  it('keeps what was typed out of the address', async () => {
    const { location } = renderPage();

    await ask('who greets people');

    await screen.findByRole('list', { name: 'Search results' });
    expect(location()).toBe(SEARCH_PATH);
  });

  it('sends the way of searching and the filters that were chosen', async () => {
    renderPage();
    const fields = await form();

    fireEvent.change(fields.getByLabelText('Search by'), { target: { value: 'lexical' } });
    fireEvent.change(fields.getByLabelText('In directory'), { target: { value: '/src/auth/' } });
    fireEvent.change(fields.getByLabelText('Languages'), {
      target: { value: 'TypeScript, Python' },
    });
    fireEvent.change(fields.getByLabelText('Kind of symbol'), { target: { value: 'class' } });
    await ask('refreshToken');

    await screen.findByRole('list', { name: 'Search results' });
    expect(sent()).toEqual({
      query: 'refreshToken',
      mode: 'lexical',
      limit: 20,
      filters: { pathPrefix: 'src/auth', languages: ['TypeScript', 'Python'], kinds: ['class'] },
    });
  });

  it('does not send a search whose filters cannot be right', async () => {
    renderPage();
    const fields = await form();

    fireEvent.change(fields.getByLabelText('In directory'), { target: { value: '../outside' } });
    await ask('refreshToken');

    expect(await screen.findByRole('alert')).toHaveTextContent(/Check the filters/);
    expect(searchMock).not.toHaveBeenCalled();

    fireEvent.change(fields.getByLabelText('In directory'), { target: { value: 'src' } });
    fireEvent.click(fields.getByRole('button', { name: 'Search' }));

    await screen.findByRole('list', { name: 'Search results' });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(sent()?.filters.pathPrefix).toBe('src');
  });

  it.each([
    ['ack_required', /private and AI processing has not been agreed to/],
    ['not_configured', /This server has no AI key/],
    ['no_embeddings', /has not been embedded yet/],
    ['quota_exhausted', /The AI quota is used up for now/],
    ['unavailable', /The AI service could not be reached/],
    ['partial', /120 of 1,234 chunks can be found by meaning so far/],
  ] as const)('explains when results were not found by meaning (%s)', async (semantic, message) => {
    searchMock.mockResolvedValue(answer(semantic));
    renderPage();

    await ask('who greets people');

    expect(await screen.findByRole('note')).toHaveTextContent(message);
    // The results by words are shown all the same.
    expect(screen.getByRole('list', { name: 'Search results' })).toBeInTheDocument();
  });

  it('says so when nothing matches', async () => {
    searchMock.mockResolvedValue(answer('used', []));
    renderPage();

    await ask('zeppelin');

    expect(await screen.findByRole('heading', { name: 'No results' })).toBeInTheDocument();
    expect(screen.getByText(/Nothing in this repository matches/)).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Search results' })).not.toBeInTheDocument();
  });

  it('shows why a search failed and tries again on request', async () => {
    searchMock.mockRejectedValueOnce(
      new ApiClientError('AI_QUOTA_EXHAUSTED', 'The AI quota is used up for now.', {
        status: 429,
        requestId: 'req-7',
      }),
    );
    renderPage();
    const fields = await form();
    fireEvent.change(fields.getByLabelText('Search by'), { target: { value: 'semantic' } });

    await ask('who greets people');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not search');
    expect(alert).toHaveTextContent('The AI quota is used up for now.');
    expect(alert).toHaveTextContent('req-7');

    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('list', { name: 'Search results' })).toBeInTheDocument();
    expect(searchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('asks again when the same search is sent a second time', async () => {
    renderPage();

    await ask('who greets people');
    await screen.findByRole('list', { name: 'Search results' });
    fireEvent.click((await form()).getByRole('button', { name: 'Search' }));

    await waitFor(() => {
      expect(searchMock).toHaveBeenCalledTimes(2);
    });
    expect(sent(1)).toEqual(BODY);
  });

  it('brings the results back when returning from a result', async () => {
    const { router, location } = renderPage();
    await ask('who greets people');
    const list = await screen.findByRole('list', { name: 'Search results' });

    fireEvent.click(within(list).getByRole('link', { name: 'README.md' }));
    expect(await screen.findByText('The file explorer')).toBeInTheDocument();
    expect(location()).toBe(`/repos/${REPOSITORY.id}/files?file=${README_RESULT.fileId}`);

    await act(() => router.navigate(-1));

    expect(await screen.findByRole('list', { name: 'Search results' })).toBeInTheDocument();
    expect((await form()).getByLabelText('What are you looking for?')).toHaveValue(
      'who greets people',
    );
    // From what was already loaded: nothing was asked a second time.
    expect(searchMock).toHaveBeenCalledTimes(1);
  });

  it('starts with the search its history entry carries', async () => {
    renderPage({
      search: { ...BODY, mode: 'lexical', filters: { ...BODY.filters, pathPrefix: 'src' } },
    });

    expect(await screen.findByRole('list', { name: 'Search results' })).toBeInTheDocument();
    const fields = await form();
    expect(fields.getByLabelText('What are you looking for?')).toHaveValue('who greets people');
    expect(fields.getByLabelText('Search by')).toHaveValue('lexical');
    expect(fields.getByLabelText('In directory')).toHaveValue('src');
    expect(sent()?.mode).toBe('lexical');
  });

  it('ignores a history entry that does not carry a search', async () => {
    renderPage({ search: { query: '', mode: 'everything' }, other: true });

    expect(await screen.findByText(/Ask in your own words/)).toBeInTheDocument();
    expect(searchMock).not.toHaveBeenCalled();
  });

  it('shows how much of the AI quota is used today', async () => {
    renderPage();

    expect(
      await screen.findByText(/AI usage today: 412 of 1,000 embedding requests · resets /),
    ).toBeInTheDocument();
  });

  it('works without the usage line when the numbers cannot be had', async () => {
    usageMock.mockRejectedValue(new ApiClientError('SERVICE_UNAVAILABLE', 'No.', { status: 503 }));
    renderPage();

    await ask('who greets people');

    expect(await screen.findByRole('list', { name: 'Search results' })).toBeInTheDocument();
    expect(screen.queryByText(/AI usage today/)).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('offers no search before the first index', async () => {
    fetchRepositoryMock.mockResolvedValue({ ...REPOSITORY, latestRun: null });
    renderPage({ search: BODY });

    expect(await screen.findByText(/has not been indexed yet/)).toBeInTheDocument();
    expect(screen.queryByRole('search')).not.toBeInTheDocument();
    expect(searchMock).not.toHaveBeenCalled();
  });

  it('offers no search once access to the repository was revoked', async () => {
    fetchRepositoryMock.mockResolvedValue({ ...READY, status: 'access_revoked' });
    renderPage({ search: BODY });

    expect(await screen.findByText(/no longer lets CodeAtlas read/)).toBeInTheDocument();
    expect(screen.queryByRole('search')).not.toBeInTheDocument();
    expect(searchMock).not.toHaveBeenCalled();
  });

  it('says so when the repository does not exist or is not the user’s', async () => {
    fetchRepositoryMock.mockRejectedValue(
      new ApiClientError('NOT_FOUND', 'Repository not found', { status: 404 }),
    );
    renderPage({ search: BODY });

    expect(
      await screen.findByRole('heading', { name: 'Repository not found' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '← All repositories' })).toHaveAttribute(
      'href',
      '/repos',
    );
    expect(searchMock).not.toHaveBeenCalled();
  });
});
