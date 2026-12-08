import type { Repository } from '@codeatlas/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatDateTime } from '../features/indexing/labels';
import { ApiClientError } from '../lib/api/client';
import { fetchInstallations } from '../lib/api/github';
import { disconnectRepository, fetchRepositories, updateRepository } from '../lib/api/repositories';
import { COMPLETED_RUN, FAILED_RUN, QUEUED_RUN, RUNNING_RUN } from '../test/fixtures';
import { renderWithQueryClient } from '../test/render';
import { RepositoriesPage } from './RepositoriesPage';

vi.mock('../lib/api/repositories', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/repositories')>()),
  fetchRepositories: vi.fn(),
  disconnectRepository: vi.fn(),
  updateRepository: vi.fn(),
}));
vi.mock('../lib/api/github', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/github')>()),
  fetchInstallations: vi.fn(),
  fetchInstallationRepositories: vi.fn(),
}));

const fetchRepositoriesMock = vi.mocked(fetchRepositories);
const disconnectMock = vi.mocked(disconnectRepository);
const updateMock = vi.mocked(updateRepository);
const fetchInstallationsMock = vi.mocked(fetchInstallations);

const HELLO: Repository = {
  id: '0193a5c2-7b1e-7c3a-9f00-00000000aaaa',
  fullName: 'octocat/Hello-World',
  isPrivate: false,
  description: 'My first repository',
  primaryLanguage: 'TypeScript',
  defaultBranch: 'main',
  trackedBranch: 'develop',
  status: 'pending',
  indexedCommitSha: null,
  lastIndexedAt: null,
  fileCount: 0,
  symbolCount: 0,
  chunkCount: 0,
  aiProcessingAcknowledged: false,
  htmlUrl: 'https://github.com/octocat/Hello-World',
  createdAt: '2026-12-06T10:00:00.000Z',
  lastPushAt: null,
  accessRevokedAt: null,
  latestRun: null,
};

const SECRET: Repository = {
  ...HELLO,
  id: '0193a5c2-7b1e-7c3a-9f00-00000000bbbb',
  fullName: 'octocat/secret-plans',
  isPrivate: true,
  description: null,
  primaryLanguage: null,
  trackedBranch: 'main',
  htmlUrl: 'https://github.com/octocat/secret-plans',
};

beforeEach(() => {
  fetchRepositoriesMock.mockReset();
  disconnectMock.mockReset();
  updateMock.mockReset();
  fetchInstallationsMock.mockReset();
  fetchRepositoriesMock.mockResolvedValue([SECRET, HELLO]);
});

function card(fullName: string): HTMLElement {
  const item = screen.getByText(fullName).closest('li');
  if (!item) {
    throw new Error(`No card for ${fullName}`);
  }
  return item;
}

describe('RepositoriesPage', () => {
  it('shows a loading state, then the connected repositories', async () => {
    renderWithQueryClient(<RepositoriesPage />);

    expect(screen.getByRole('heading', { name: 'Repositories' })).toBeInTheDocument();
    expect(screen.getByText('Loading repositories…')).toBeInTheDocument();

    const list = await screen.findByRole('list', { name: 'Connected repositories' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);

    const hello = within(card('octocat/Hello-World'));
    // The name leads to the repository's own page; GitHub is a separate link.
    expect(hello.getByRole('link', { name: 'octocat/Hello-World' })).toHaveAttribute(
      'href',
      `/repos/${HELLO.id}`,
    );
    const onGithub = hello.getByRole('link', { name: 'octocat/Hello-World on GitHub' });
    expect(onGithub).toHaveAttribute('href', 'https://github.com/octocat/Hello-World');
    expect(onGithub).toHaveAttribute('rel', 'noopener noreferrer');
    expect(hello.getByText('Public')).toBeInTheDocument();
    expect(hello.getByText('Not indexed yet')).toBeInTheDocument();
    expect(hello.getByText('My first repository')).toBeInTheDocument();
    expect(hello.getByText('develop')).toBeInTheDocument();
    expect(hello.getByText(/TypeScript/)).toBeInTheDocument();

    expect(within(card('octocat/secret-plans')).getByText('Private')).toBeInTheDocument();
  });

  it('invites the user to connect a repository when there are none', async () => {
    fetchRepositoriesMock.mockResolvedValue([]);
    renderWithQueryClient(<RepositoriesPage />);

    expect(await screen.findByText('No repositories connected yet.')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Connected repositories' })).not.toBeInTheDocument();
  });

  it('explains a failure to load and retries on request', async () => {
    fetchRepositoriesMock.mockRejectedValueOnce(
      new ApiClientError('NETWORK_ERROR', 'Cannot reach the CodeAtlas API.'),
    );
    renderWithQueryClient(<RepositoriesPage />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load your repositories');
    expect(alert).toHaveTextContent('Cannot reach the CodeAtlas API.');

    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('octocat/Hello-World')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('opens the connect dialog', async () => {
    fetchInstallationsMock.mockReturnValue(new Promise(() => undefined));
    renderWithQueryClient(<RepositoriesPage />);
    await screen.findByText('octocat/Hello-World');

    fireEvent.click(screen.getByRole('button', { name: 'Connect repository' }));

    expect(screen.getByRole('dialog', { name: 'Connect a repository' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('disconnects a repository only after confirmation', async () => {
    disconnectMock.mockResolvedValue(undefined);
    renderWithQueryClient(<RepositoriesPage />);
    await screen.findByText('octocat/Hello-World');

    fireEvent.click(screen.getByRole('button', { name: 'Disconnect octocat/Hello-World' }));

    const dialog = screen.getByRole('dialog', { name: 'Disconnect octocat/Hello-World?' });
    expect(dialog).toHaveTextContent('deletes everything CodeAtlas has stored about it');
    expect(dialog).toHaveTextContent('The repository on GitHub is not changed');
    expect(disconnectMock).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Disconnect' }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(disconnectMock).toHaveBeenCalledTimes(1);
    expect(disconnectMock.mock.calls[0]?.[0]).toBe(HELLO.id);
    expect(screen.queryByText('octocat/Hello-World')).not.toBeInTheDocument();
    expect(screen.getByText('octocat/secret-plans')).toBeInTheDocument();
  });

  it('keeps the repository when the confirmation is cancelled', async () => {
    renderWithQueryClient(<RepositoriesPage />);
    await screen.findByText('octocat/Hello-World');

    fireEvent.click(screen.getByRole('button', { name: 'Disconnect octocat/Hello-World' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(disconnectMock).not.toHaveBeenCalled();
    expect(screen.getByText('octocat/Hello-World')).toBeInTheDocument();
  });

  it('keeps the repository and explains when disconnecting fails', async () => {
    disconnectMock.mockRejectedValue(
      new ApiClientError('INTERNAL_ERROR', 'An unexpected error occurred', {
        status: 500,
        requestId: 'req-42',
      }),
    );
    renderWithQueryClient(<RepositoriesPage />);
    await screen.findByText('octocat/Hello-World');

    fireEvent.click(screen.getByRole('button', { name: 'Disconnect octocat/Hello-World' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Disconnect' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not disconnect the repository');
    expect(alert).toHaveTextContent('req-42');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getAllByText('octocat/Hello-World').length).toBeGreaterThan(0);
  });

  it('flags a private repository without agreement and saves the agreement', async () => {
    updateMock.mockResolvedValue({ ...SECRET, aiProcessingAcknowledged: true });
    renderWithQueryClient(<RepositoriesPage />);
    await screen.findByText('octocat/secret-plans');

    expect(
      within(card('octocat/secret-plans')).getByText(/AI features are off/),
    ).toBeInTheDocument();
    // A public repository needs no agreement.
    expect(
      within(card('octocat/Hello-World')).queryByText(/AI features are off/),
    ).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', { name: 'Review AI processing for octocat/secret-plans' }),
    );
    const dialog = screen.getByRole('dialog', { name: 'AI processing for octocat/secret-plans' });
    const save = within(dialog).getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();

    fireEvent.click(within(dialog).getByRole('checkbox'));
    fireEvent.click(save);

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(updateMock).toHaveBeenCalledWith(SECRET.id, { aiProcessingAcknowledged: true });
    expect(screen.queryByText(/AI features are off/)).not.toBeInTheDocument();
  });

  it('leaves the agreement unset when the review is dismissed', async () => {
    renderWithQueryClient(<RepositoriesPage />);
    await screen.findByText('octocat/secret-plans');

    fireEvent.click(
      screen.getByRole('button', { name: 'Review AI processing for octocat/secret-plans' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));

    expect(updateMock).not.toHaveBeenCalled();
    expect(screen.getByText(/AI features are off/)).toBeInTheDocument();
  });

  it('explains a repository whose access was removed on GitHub and still lets it be disconnected', async () => {
    fetchRepositoriesMock.mockResolvedValue([
      {
        ...SECRET,
        status: 'access_revoked',
        indexedCommitSha: 'a'.repeat(40),
        accessRevokedAt: '2026-12-08T10:00:00.000Z',
      },
    ]);
    renderWithQueryClient(<RepositoriesPage />);
    await screen.findByText('octocat/secret-plans');

    const revoked = within(card('octocat/secret-plans'));
    expect(revoked.getByText('Access removed on GitHub')).toBeInTheDocument();
    expect(revoked.getByText(/GitHub no longer lets CodeAtlas read/)).toHaveTextContent(
      `Its index and chats will be deleted after ${formatDateTime('2026-12-15T10:00:00.000Z')}`,
    );
    expect(revoked.queryByText(/AI features are off/)).not.toBeInTheDocument();
    expect(revoked.getByRole('button', { name: 'Disconnect octocat/secret-plans' })).toBeEnabled();
  });

  it('shows what a run in progress is doing', async () => {
    fetchRepositoriesMock.mockResolvedValue([
      { ...HELLO, status: 'indexing', latestRun: RUNNING_RUN },
    ]);
    renderWithQueryClient(<RepositoriesPage />);
    await screen.findByText('octocat/Hello-World');

    const hello = within(card('octocat/Hello-World'));
    expect(hello.getByText('Indexing…')).toBeInTheDocument();
    expect(hello.getByRole('status')).toHaveTextContent('Checking files · 50 of 200 files');
  });

  it('refreshes by itself while a repository is being indexed', async () => {
    fetchRepositoriesMock
      .mockResolvedValueOnce([{ ...HELLO, status: 'pending', latestRun: QUEUED_RUN }])
      .mockResolvedValue([{ ...HELLO, status: 'ready', fileCount: 150, latestRun: COMPLETED_RUN }]);
    renderWithQueryClient(<RepositoriesPage />);
    await screen.findByText('octocat/Hello-World');
    expect(within(card('octocat/Hello-World')).getByRole('status')).toHaveTextContent(
      'Waiting for a worker to pick it up…',
    );

    // Nothing is clicked: the list asks again on its own.
    expect(await screen.findByText('Ready', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(within(card('octocat/Hello-World')).getByText(/150 files indexed/)).toBeInTheDocument();
    expect(within(card('octocat/Hello-World')).queryByRole('status')).not.toBeInTheDocument();
  }, 10_000);

  it('does not keep asking when nothing is being indexed', async () => {
    renderWithQueryClient(<RepositoriesPage />);
    await screen.findByText('octocat/Hello-World');

    await new Promise((resolve) => setTimeout(resolve, 2500));

    expect(fetchRepositoriesMock).toHaveBeenCalledTimes(1);
  }, 10_000);

  it('says why indexing failed', async () => {
    fetchRepositoriesMock.mockResolvedValue([
      { ...HELLO, status: 'failed', latestRun: FAILED_RUN },
    ]);
    renderWithQueryClient(<RepositoriesPage />);
    await screen.findByText('octocat/Hello-World');

    const hello = within(card('octocat/Hello-World'));
    expect(hello.getByText('Indexing failed')).toBeInTheDocument();
    expect(
      hello.getByText('The tracked branch does not exist in the repository.'),
    ).toBeInTheDocument();
  });
});
