import type { Repository } from '@codeatlas/shared';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatDateTime } from '../features/indexing/labels';
import { ApiClientError } from '../lib/api/client';
import { fetchIndexRun, fetchIndexRuns, startIndexRun } from '../lib/api/indexing';
import { fetchRepository } from '../lib/api/repositories';
import {
  COMPLETED_DETAIL,
  COMPLETED_RUN,
  EMBEDDING_RUN,
  detailOf,
  FAILED_RUN,
  QUEUED_RUN,
  REPOSITORY,
  RUNNING_RUN,
} from '../test/fixtures';
import { renderRoutes } from '../test/render';
import { RepositoryPage } from './RepositoryPage';

vi.mock('../lib/api/repositories', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/repositories')>()),
  fetchRepository: vi.fn(),
}));
vi.mock('../lib/api/indexing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/indexing')>()),
  fetchIndexRuns: vi.fn(),
  fetchIndexRun: vi.fn(),
  startIndexRun: vi.fn(),
}));

const fetchRepositoryMock = vi.mocked(fetchRepository);
const fetchRunsMock = vi.mocked(fetchIndexRuns);
const fetchRunMock = vi.mocked(fetchIndexRun);
const startMock = vi.mocked(startIndexRun);

const READY: Repository = {
  ...REPOSITORY,
  status: 'ready',
  indexedCommitSha: COMPLETED_RUN.headCommitSha,
  lastIndexedAt: COMPLETED_RUN.finishedAt,
  fileCount: 150,
  latestRun: COMPLETED_RUN,
};

beforeEach(() => {
  fetchRepositoryMock.mockReset();
  fetchRunsMock.mockReset();
  fetchRunMock.mockReset();
  startMock.mockReset();
  fetchRunsMock.mockResolvedValue([]);
});

function renderPage(repositoryId: string = REPOSITORY.id) {
  return renderRoutes(
    [
      { path: '/repos/:repositoryId', element: <RepositoryPage /> },
      { path: '/repos', element: <p>The list of repositories</p> },
    ],
    `/repos/${repositoryId}`,
  );
}

function panel() {
  return within(screen.getByRole('region', { name: /Index/ }));
}

describe('RepositoryPage', () => {
  it('shows a repository that has never been indexed, with a way to start', async () => {
    fetchRepositoryMock.mockResolvedValue({ ...REPOSITORY, latestRun: null });
    renderPage();

    expect(screen.getByText('Loading repository…')).toBeInTheDocument();
    expect(
      await screen.findByRole('heading', { name: /octocat\/Hello-World/ }),
    ).toBeInTheDocument();
    expect(fetchRepositoryMock.mock.calls[0]?.[0]).toBe(REPOSITORY.id);
    expect(screen.getByText('Public')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View on GitHub' })).toHaveAttribute(
      'href',
      'https://github.com/octocat/Hello-World',
    );
    expect(screen.getByRole('link', { name: '← All repositories' })).toHaveAttribute(
      'href',
      '/repos',
    );

    expect(panel().getByText('This repository has not been indexed yet.')).toBeInTheDocument();
    expect(panel().getByRole('button', { name: 'Index now' })).toBeEnabled();
    expect(await screen.findByText('No runs yet.')).toBeInTheDocument();
    // There is no run to ask about.
    expect(fetchRunMock).not.toHaveBeenCalled();
  });

  it('shows a completed index: commit, what was found, and why files were left out', async () => {
    fetchRepositoryMock.mockResolvedValue(READY);
    fetchRunsMock.mockResolvedValue([COMPLETED_RUN]);
    fetchRunMock.mockResolvedValue(COMPLETED_DETAIL);
    renderPage();

    await screen.findByRole('heading', { name: /octocat\/Hello-World/ });
    expect(panel().getByText('Completed')).toBeInTheDocument();
    expect(panel().getByText('7fd1a60')).toBeInTheDocument();
    expect(panel().getByText(/took 42 s/)).toBeInTheDocument();
    expect(panel().getByRole('button', { name: 'Re-index' })).toBeEnabled();

    const reasons = await panel().findByRole('list', { name: 'Reasons files were left out' });
    expect(
      within(reasons)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['In a dependency or build directory40', 'Binary file9', 'May contain secrets1']);
    expect(panel().getByText('Files to index').nextElementSibling).toHaveTextContent('150');
    expect(panel().getByText('Files left out').nextElementSibling).toHaveTextContent('50');
    expect(fetchRunMock.mock.calls[0]?.slice(0, 2)).toEqual([REPOSITORY.id, COMPLETED_RUN.id]);

    const history = await screen.findByRole('table', { name: 'Recent index runs' });
    const rows = within(history).getAllByRole('row');
    expect(rows).toHaveLength(2);
    expect(rows[1]).toHaveTextContent('When connected');
    expect(rows[1]).toHaveTextContent('Completed');
    expect(rows[1]).toHaveTextContent('200');
    expect(rows[1]).toHaveTextContent('42 s');
    expect(panel().queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('shows progress while a run is under way, and the result once it ends', async () => {
    fetchRepositoryMock
      .mockResolvedValueOnce({ ...REPOSITORY, status: 'indexing', latestRun: RUNNING_RUN })
      .mockResolvedValue(READY);
    fetchRunsMock.mockResolvedValueOnce([RUNNING_RUN]).mockResolvedValue([COMPLETED_RUN]);
    fetchRunMock.mockResolvedValueOnce(detailOf(RUNNING_RUN)).mockResolvedValue(COMPLETED_DETAIL);
    renderPage();

    await screen.findByRole('heading', { name: /octocat\/Hello-World/ });
    expect(panel().getByText('Running')).toBeInTheDocument();
    expect(panel().getByRole('status')).toHaveTextContent('Checking files · 50 of 200 files');
    expect(panel().getByRole('progressbar')).toHaveAttribute('aria-valuenow', '25');
    // No second run can be started on top of this one.
    expect(panel().getByRole('button', { name: 'Index now' })).toBeDisabled();

    // The page asks again by itself; nothing is clicked.
    expect(await panel().findByText('Completed', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(
      await panel().findByRole('list', { name: 'Reasons files were left out' }, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(panel().queryByRole('progressbar')).not.toBeInTheDocument();
    expect(panel().getByRole('button', { name: 'Re-index' })).toBeEnabled();
    expect(fetchRepositoryMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  }, 10_000);

  it('shows a download in progress without a percentage', async () => {
    fetchRepositoryMock.mockResolvedValue({
      ...REPOSITORY,
      status: 'indexing',
      latestRun: { ...RUNNING_RUN, stage: 'fetching', filesTotal: 0, filesProcessed: 12 },
    });
    fetchRunMock.mockReturnValue(new Promise(() => undefined));
    renderPage();

    await screen.findByRole('heading', { name: /octocat\/Hello-World/ });
    expect(panel().getByRole('status')).toHaveTextContent(
      'Downloading the repository · 12 files so far',
    );
    expect(panel().getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');
  });

  it('explains a failed run and offers to try again', async () => {
    fetchRepositoryMock.mockResolvedValue({
      ...REPOSITORY,
      status: 'failed',
      latestRun: FAILED_RUN,
    });
    fetchRunsMock.mockResolvedValue([FAILED_RUN]);
    fetchRunMock.mockResolvedValue(detailOf(FAILED_RUN));
    renderPage();

    await screen.findByRole('heading', { name: /octocat\/Hello-World/ });
    const alert = panel().getByRole('alert');
    expect(alert).toHaveTextContent('Indexing failed');
    expect(alert).toHaveTextContent('The tracked branch does not exist in the repository.');
    expect(alert).toHaveTextContent('BRANCH_NOT_FOUND');
    expect(panel().getByRole('button', { name: 'Try again' })).toBeEnabled();

    const history = await screen.findByRole('table', { name: 'Recent index runs' });
    expect(within(history).getAllByRole('row')[1]).toHaveTextContent('Failed');
  });

  it('starts a run and shows it at once', async () => {
    fetchRepositoryMock.mockResolvedValueOnce({ ...REPOSITORY, latestRun: null });
    const started = { ...QUEUED_RUN, trigger: 'manual' as const };
    fetchRepositoryMock.mockResolvedValue({ ...REPOSITORY, latestRun: started });
    fetchRunMock.mockResolvedValue(detailOf(started));
    startMock.mockResolvedValue(started);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Index now' }));

    expect(await panel().findByText('Queued')).toBeInTheDocument();
    expect(panel().getByRole('status')).toHaveTextContent('Waiting for a worker to pick it up…');
    expect(startMock).toHaveBeenCalledTimes(1);
    expect(startMock.mock.calls[0]?.[0]).toBe(REPOSITORY.id);
    await waitFor(() => {
      expect(panel().getByRole('button', { name: 'Index now' })).toBeDisabled();
    });
  });

  it('offers to sync an indexed repository, and still to index it all again', async () => {
    fetchRepositoryMock.mockResolvedValueOnce(READY);
    const started = {
      ...QUEUED_RUN,
      id: '0193a5c2-7b1e-7c3a-9f00-0000000000c2',
      trigger: 'manual' as const,
      type: 'incremental' as const,
    };
    fetchRepositoryMock.mockResolvedValue({ ...READY, status: 'indexing', latestRun: started });
    fetchRunsMock.mockResolvedValue([COMPLETED_RUN]);
    fetchRunMock.mockImplementation((_repositoryId, runId) =>
      Promise.resolve(runId === started.id ? detailOf(started) : COMPLETED_DETAIL),
    );
    startMock.mockResolvedValue(started);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Sync now' }));

    expect(await panel().findByText('Queued')).toBeInTheDocument();
    expect(panel().getByText(/^Sync ·/)).toBeInTheDocument();
    expect(startMock.mock.calls[0]?.slice(0, 2)).toEqual([REPOSITORY.id, 'incremental']);
    await waitFor(() => {
      expect(panel().getByRole('button', { name: 'Sync now' })).toBeDisabled();
    });
    expect(panel().getByRole('button', { name: 'Re-index' })).toBeDisabled();
  });

  it('asks for a full run from the re-index button', async () => {
    fetchRepositoryMock.mockResolvedValue(READY);
    fetchRunsMock.mockResolvedValue([COMPLETED_RUN]);
    fetchRunMock.mockResolvedValue(COMPLETED_DETAIL);
    startMock.mockResolvedValue({ ...QUEUED_RUN, trigger: 'manual' });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Re-index' }));

    await waitFor(() => {
      expect(startMock).toHaveBeenCalledTimes(1);
    });
    expect(startMock.mock.calls[0]?.slice(0, 2)).toEqual([REPOSITORY.id, 'full']);
  });

  it('offers no sync before the first index or once access is revoked', async () => {
    fetchRepositoryMock.mockResolvedValue({ ...REPOSITORY, latestRun: null });
    const first = renderPage();
    await screen.findByRole('heading', { name: /octocat\/Hello-World/ });
    expect(panel().getByRole('button', { name: 'Index now' })).toBeInTheDocument();
    expect(panel().queryByRole('button', { name: 'Sync now' })).not.toBeInTheDocument();
    first.queryClient.clear();
    cleanup();

    fetchRepositoryMock.mockResolvedValue({ ...READY, status: 'access_revoked' });
    renderPage();
    await screen.findByRole('heading', { name: /octocat\/Hello-World/ });
    expect(panel().getByRole('button', { name: 'Check access again' })).toBeInTheDocument();
    expect(panel().queryByRole('button', { name: 'Sync now' })).not.toBeInTheDocument();
  });

  it('explains when a run cannot be started', async () => {
    fetchRepositoryMock.mockResolvedValue({ ...REPOSITORY, latestRun: null });
    startMock.mockRejectedValue(
      new ApiClientError('RATE_LIMITED', 'Too many requests. Try again later.', {
        status: 429,
        requestId: 'req-42',
      }),
    );
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Index now' }));

    const alert = await panel().findByRole('alert');
    expect(alert).toHaveTextContent('Could not start indexing');
    expect(alert).toHaveTextContent('Too many requests. Try again later.');
    expect(alert).toHaveTextContent('req-42');
    expect(panel().getByRole('button', { name: 'Index now' })).toBeEnabled();
  });

  it('shows that access was removed when starting a run reveals it', async () => {
    fetchRepositoryMock.mockResolvedValueOnce(READY);
    fetchRepositoryMock.mockResolvedValue({ ...READY, status: 'access_revoked' });
    fetchRunsMock.mockResolvedValue([COMPLETED_RUN]);
    fetchRunMock.mockResolvedValue(COMPLETED_DETAIL);
    startMock.mockRejectedValue(
      new ApiClientError(
        'REPOSITORY_ACCESS_REVOKED',
        'GitHub access to this repository was revoked',
        {
          status: 403,
        },
      ),
    );
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Re-index' }));

    expect(
      await panel().findByText(/GitHub no longer lets CodeAtlas read this repository/),
    ).toBeInTheDocument();
    expect(panel().getByRole('button', { name: 'Check access again' })).toBeEnabled();
  });

  it('asks for nothing it would be refused when access is revoked', async () => {
    fetchRepositoryMock.mockResolvedValue({ ...READY, status: 'access_revoked' });
    renderPage();

    await screen.findByRole('heading', { name: /octocat\/Hello-World/ });
    expect(panel().getByText(/GitHub no longer lets CodeAtlas read/)).toBeInTheDocument();
    expect(panel().getByRole('button', { name: 'Check access again' })).toBeEnabled();
    expect(screen.queryByRole('heading', { name: 'Recent runs' })).not.toBeInTheDocument();
    expect(fetchRunsMock).not.toHaveBeenCalled();
    expect(fetchRunMock).not.toHaveBeenCalled();
  });

  it('says when GitHub last reported a push, or that none was received', async () => {
    fetchRepositoryMock.mockResolvedValue(READY);
    const first = renderPage();
    await screen.findByRole('heading', { name: /octocat\/Hello-World/ });
    expect(
      panel().getByText(
        /No push to main received from GitHub yet\. CodeAtlas checks GitHub every hour/,
      ),
    ).toBeInTheDocument();
    first.queryClient.clear();
    cleanup();

    const pushedAt = '2026-12-08T09:30:00.000Z';
    fetchRepositoryMock.mockResolvedValue({ ...READY, lastPushAt: pushedAt });
    renderPage();
    await screen.findByRole('heading', { name: /octocat\/Hello-World/ });
    expect(panel().getByText(/Last push to main received/)).toHaveTextContent(
      formatDateTime(pushedAt),
    );
    expect(panel().getByText(formatDateTime(pushedAt))).toHaveAttribute('dateTime', pushedAt);
  });

  it('tells the owner when the data of a repository whose access was lost will be deleted', async () => {
    fetchRepositoryMock.mockResolvedValue({
      ...READY,
      status: 'access_revoked',
      accessRevokedAt: '2026-12-08T10:00:00.000Z',
    });
    renderPage();

    await screen.findByRole('heading', { name: /octocat\/Hello-World/ });
    expect(panel().getByText(/GitHub no longer lets CodeAtlas read/)).toHaveTextContent(
      `Its index and chats will be deleted after ${formatDateTime('2026-12-15T10:00:00.000Z')} unless access is restored.`,
    );
    expect(panel().queryByText(/push/)).not.toBeInTheDocument();
  });

  it('says so when the repository does not exist or is not the user’s', async () => {
    fetchRepositoryMock.mockRejectedValue(
      new ApiClientError('NOT_FOUND', 'Repository not found', { status: 404 }),
    );
    const { location } = renderPage();

    expect(
      await screen.findByRole('heading', { name: 'Repository not found' }),
    ).toBeInTheDocument();
    expect(fetchRunsMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('link', { name: '← All repositories' }));
    expect(await screen.findByText('The list of repositories')).toBeInTheDocument();
    expect(location()).toBe('/repos');
  });

  it('treats an address that is not a repository ID the same way', async () => {
    fetchRepositoryMock.mockRejectedValue(
      new ApiClientError('VALIDATION_ERROR', 'Request validation failed', { status: 400 }),
    );
    renderPage('not-an-id');

    expect(
      await screen.findByRole('heading', { name: 'Repository not found' }),
    ).toBeInTheDocument();
  });

  it('explains a failure to load and retries on request', async () => {
    fetchRepositoryMock.mockRejectedValueOnce(
      new ApiClientError('NETWORK_ERROR', 'Cannot reach the CodeAtlas API.'),
    );
    fetchRepositoryMock.mockResolvedValue({ ...REPOSITORY, latestRun: null });
    renderPage();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load this repository');

    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(
      await screen.findByRole('heading', { name: /octocat\/Hello-World/ }),
    ).toBeInTheDocument();
  });

  it('links to the files of an indexed repository, with what the index holds', async () => {
    fetchRepositoryMock.mockResolvedValue({ ...READY, symbolCount: 1200, chunkCount: 3400 });
    fetchRunsMock.mockResolvedValue([COMPLETED_RUN]);
    fetchRunMock.mockResolvedValue(COMPLETED_DETAIL);
    renderPage();

    const code = within(await screen.findByRole('region', { name: 'Code' }));
    expect(code.getByText('150 files · 1,200 symbols · 3,400 chunks')).toBeInTheDocument();
    expect(code.getByRole('link', { name: 'Browse files' })).toHaveAttribute(
      'href',
      `/repos/${REPOSITORY.id}/files`,
    );
    expect(code.getByRole('link', { name: 'Search' })).toHaveAttribute(
      'href',
      `/repos/${REPOSITORY.id}/search`,
    );
    expect(code.getByRole('link', { name: 'Ask' })).toHaveAttribute(
      'href',
      `/repos/${REPOSITORY.id}/chat`,
    );
    expect(code.getByRole('link', { name: 'Architecture' })).toHaveAttribute(
      'href',
      `/repos/${REPOSITORY.id}/architecture`,
    );
    expect(code.getByRole('link', { name: 'Impact' })).toHaveAttribute(
      'href',
      `/repos/${REPOSITORY.id}/impact`,
    );
  });

  it('shows how far the embedding is while the repository can already be used', async () => {
    fetchRepositoryMock.mockResolvedValue({ ...READY, latestRun: EMBEDDING_RUN });
    fetchRunsMock.mockResolvedValue([EMBEDDING_RUN]);
    fetchRunMock.mockResolvedValue(detailOf(EMBEDDING_RUN));
    renderPage();

    await screen.findByRole('heading', { name: /octocat\/Hello-World/ });
    expect(panel().getByText('Running')).toBeInTheDocument();
    expect(panel().getByText('Embedding code for search · 120 of 400 chunks')).toBeInTheDocument();
    // The bar follows the chunks: every file is long done.
    expect(panel().getByRole('progressbar')).toHaveAttribute('aria-valuenow', '30');
    expect(panel().getByText(/can already be browsed and searched by words/)).toBeInTheDocument();
    expect(panel().getByRole('button', { name: 'Re-index' })).toBeDisabled();
    // Browsing and searching do not wait for it.
    const code = within(screen.getByRole('region', { name: 'Code' }));
    expect(code.getByRole('link', { name: 'Search' })).toBeInTheDocument();
    expect(code.getByRole('link', { name: 'Browse files' })).toBeInTheDocument();
  });

  it('says until when a run waits for the AI quota', async () => {
    const waiting = { ...EMBEDDING_RUN, waitingUntil: '2026-12-08T08:00:00.000Z' };
    fetchRepositoryMock.mockResolvedValue({ ...READY, latestRun: waiting });
    fetchRunsMock.mockResolvedValue([waiting]);
    fetchRunMock.mockResolvedValue(detailOf(waiting));
    renderPage();

    await screen.findByRole('heading', { name: /octocat\/Hello-World/ });
    expect(panel().getByText(/waiting for the AI quota until /)).toBeInTheDocument();
  });

  it('offers no files before the first index or once access is revoked', async () => {
    fetchRepositoryMock.mockResolvedValue({ ...REPOSITORY, latestRun: null });
    const first = renderPage();
    await screen.findByRole('heading', { name: /octocat\/Hello-World/ });
    expect(screen.queryByRole('link', { name: 'Browse files' })).not.toBeInTheDocument();
    first.queryClient.clear();
    cleanup();

    fetchRepositoryMock.mockResolvedValue({ ...READY, status: 'access_revoked' });
    renderPage();
    await screen.findByRole('heading', { name: /octocat\/Hello-World/ });
    expect(screen.queryByRole('link', { name: 'Browse files' })).not.toBeInTheDocument();
  });
  it('keeps the page usable when the run history cannot be loaded', async () => {
    fetchRepositoryMock.mockResolvedValue(READY);
    fetchRunMock.mockResolvedValue(COMPLETED_DETAIL);
    fetchRunsMock.mockRejectedValue(
      new ApiClientError('INTERNAL_ERROR', 'An unexpected error occurred'),
    );
    renderPage();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load the run history');
    expect(panel().getByRole('button', { name: 'Re-index' })).toBeEnabled();
  });
});
