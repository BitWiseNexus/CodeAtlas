import type {
  ConnectableRepositoriesResponse,
  ConnectableRepository,
  GithubInstallation,
  Repository,
} from '@codeatlas/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../lib/api/client';
import { fetchInstallationRepositories, fetchInstallations } from '../../lib/api/github';
import { connectRepository, repositoriesQueryKey } from '../../lib/api/repositories';
import { renderWithQueryClient } from '../../test/render';
import { ConnectRepositoryDialog } from './ConnectRepositoryDialog';

vi.mock('../../lib/api/github', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api/github')>()),
  fetchInstallations: vi.fn(),
  fetchInstallationRepositories: vi.fn(),
}));
vi.mock('../../lib/api/repositories', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api/repositories')>()),
  connectRepository: vi.fn(),
}));

const fetchInstallationsMock = vi.mocked(fetchInstallations);
const fetchRepositoriesMock = vi.mocked(fetchInstallationRepositories);
const connectMock = vi.mocked(connectRepository);

const INSTALL_URL = 'https://github.com/apps/codeatlas/installations/new';

const OCTOCAT: GithubInstallation = {
  id: '0193a5c2-7b1e-7c3a-9f00-000000000001',
  githubInstallationId: 60000001,
  accountLogin: 'octocat',
  accountType: 'User',
  repositorySelection: 'selected',
  suspended: false,
  settingsUrl: 'https://github.com/settings/installations/60000001',
};
const ACME: GithubInstallation = {
  ...OCTOCAT,
  id: '0193a5c2-7b1e-7c3a-9f00-000000000002',
  githubInstallationId: 60000002,
  accountLogin: 'acme',
  accountType: 'Organization',
  settingsUrl: null,
};

const PUBLIC: ConnectableRepository = {
  githubRepoId: 1296269,
  fullName: 'octocat/Hello-World',
  isPrivate: false,
  description: 'My first repository',
  defaultBranch: 'main',
  htmlUrl: 'https://github.com/octocat/Hello-World',
  connectedRepositoryId: null,
};
const PRIVATE: ConnectableRepository = {
  ...PUBLIC,
  githubRepoId: 1296270,
  fullName: 'octocat/secret-plans',
  isPrivate: true,
  description: null,
};
const ALREADY: ConnectableRepository = {
  ...PUBLIC,
  githubRepoId: 1296271,
  fullName: 'octocat/already-here',
  description: null,
  connectedRepositoryId: '0193a5c2-7b1e-7c3a-9f00-00000000aaaa',
};

const CONNECTED: Repository = {
  id: '0193a5c2-7b1e-7c3a-9f00-00000000bbbb',
  fullName: 'octocat/Hello-World',
  isPrivate: false,
  description: null,
  primaryLanguage: null,
  defaultBranch: 'main',
  trackedBranch: 'main',
  status: 'pending',
  indexedCommitSha: null,
  lastIndexedAt: null,
  fileCount: 0,
  symbolCount: 0,
  chunkCount: 0,
  aiProcessingAcknowledged: false,
  htmlUrl: null,
  createdAt: '2026-12-06T10:00:00.000Z',
  lastPushAt: null,
  accessRevokedAt: null,
  latestRun: null,
};

function page(
  data: ConnectableRepository[],
  meta: Partial<ConnectableRepositoriesResponse['meta']> = {},
): ConnectableRepositoriesResponse {
  return {
    data,
    meta: {
      page: 1,
      pageSize: 30,
      totalCount: data.length,
      hasNextPage: false,
      incomplete: false,
      ...meta,
    },
  };
}

function renderDialog() {
  const onClose = vi.fn();
  const view = renderWithQueryClient(<ConnectRepositoryDialog onClose={onClose} />);
  return { onClose, ...view };
}

beforeEach(() => {
  fetchInstallationsMock.mockReset();
  fetchRepositoriesMock.mockReset();
  connectMock.mockReset();
  fetchInstallationsMock.mockResolvedValue({ installations: [OCTOCAT], installUrl: INSTALL_URL });
  fetchRepositoriesMock.mockResolvedValue(page([PUBLIC, PRIVATE, ALREADY]));
  connectMock.mockResolvedValue(CONNECTED);
});

describe('ConnectRepositoryDialog: from the GitHub App', () => {
  it('lists the repositories of the first installation', async () => {
    renderDialog();

    expect(screen.getByRole('dialog', { name: 'Connect a repository' })).toBeInTheDocument();
    expect(screen.getByText('Loading your GitHub installations…')).toBeInTheDocument();

    const list = await screen.findByRole('list', { name: 'Repositories you can connect' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);
    expect(within(list).getByText('My first repository')).toBeInTheDocument();
    expect(within(list).getByText('Private')).toBeInTheDocument();
    expect(fetchRepositoriesMock).toHaveBeenCalledWith(
      OCTOCAT.id,
      { q: '', page: 1 },
      expect.anything(),
    );
  });

  it('shows a repository that is already connected as such, without a button', async () => {
    renderDialog();

    await screen.findByRole('list', { name: 'Repositories you can connect' });

    expect(screen.getByText('Connected')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Connect octocat/already-here' }),
    ).not.toBeInTheDocument();
  });

  it('connects a public repository straight away, updates the list and closes', async () => {
    const { onClose, queryClient } = renderDialog();
    queryClient.setQueryData(repositoriesQueryKey, []);

    fireEvent.click(await screen.findByRole('button', { name: 'Connect octocat/Hello-World' }));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(connectMock.mock.calls[0]?.[0]).toEqual({
      installationId: OCTOCAT.id,
      githubRepoId: PUBLIC.githubRepoId,
    });
    expect(queryClient.getQueryData(repositoriesQueryKey)).toEqual([CONNECTED]);
  });

  it('explains AI processing before connecting a private repository, and sends the agreement', async () => {
    const { onClose } = renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Connect octocat/secret-plans' }));

    expect(
      screen.getByRole('dialog', { name: 'Connect octocat/secret-plans' }),
    ).toBeInTheDocument();
    expect(screen.getByText('This repository is private')).toBeInTheDocument();
    expect(screen.getByText(/Google may use what is sent/)).toBeInTheDocument();
    expect(connectMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(connectMock.mock.calls[0]?.[0]).toEqual({
      installationId: OCTOCAT.id,
      githubRepoId: PRIVATE.githubRepoId,
      aiProcessingAcknowledged: true,
    });
  });

  it('connects a private repository without agreement only when the user says so', async () => {
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Connect octocat/secret-plans' }));
    fireEvent.click(screen.getByRole('button', { name: 'Connect without AI features' }));

    await waitFor(() => {
      expect(connectMock).toHaveBeenCalledTimes(1);
    });
    expect(connectMock.mock.calls[0]?.[0]).toMatchObject({ aiProcessingAcknowledged: false });
  });

  it('goes back from the private-repository step without connecting', async () => {
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Connect octocat/secret-plans' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    expect(await screen.findByRole('dialog', { name: 'Connect a repository' })).toBeInTheDocument();
    expect(connectMock).not.toHaveBeenCalled();
  });

  it('searches by name when the search is submitted', async () => {
    renderDialog();
    await screen.findByRole('list', { name: 'Repositories you can connect' });
    fetchRepositoriesMock.mockResolvedValue(page([]));

    fireEvent.change(screen.getByLabelText('Find by name'), { target: { value: ' payments ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));

    expect(await screen.findByText('No repository name contains “payments”.')).toBeInTheDocument();
    expect(fetchRepositoriesMock).toHaveBeenLastCalledWith(
      OCTOCAT.id,
      { q: 'payments', page: 1 },
      expect.anything(),
    );
  });

  it('pages forwards and backwards', async () => {
    fetchRepositoriesMock.mockImplementation((_id, search) =>
      Promise.resolve(
        search.page === 1
          ? page([PUBLIC], { totalCount: 31, hasNextPage: true })
          : page([PRIVATE], { page: 2, totalCount: 31 }),
      ),
    );
    renderDialog();

    expect(await screen.findByText('Page 1 · 31 repositories')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    expect(await screen.findByText('Page 2 · 31 repositories')).toBeInTheDocument();
    expect(screen.getByText('octocat/secret-plans')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));

    expect(await screen.findByText('Page 1 · 31 repositories')).toBeInTheDocument();
  });

  it('switches account and starts again from the first page without a filter', async () => {
    fetchInstallationsMock.mockResolvedValue({
      installations: [OCTOCAT, ACME],
      installUrl: INSTALL_URL,
    });
    renderDialog();
    await screen.findByRole('list', { name: 'Repositories you can connect' });
    fireEvent.change(screen.getByLabelText('Find by name'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));

    fireEvent.change(screen.getByLabelText('Account'), { target: { value: ACME.id } });

    await waitFor(() => {
      expect(fetchRepositoriesMock).toHaveBeenLastCalledWith(
        ACME.id,
        { q: '', page: 1 },
        expect.anything(),
      );
    });
    expect(screen.getByLabelText('Find by name')).toHaveValue('');
  });

  it('says so when a search could not cover every repository', async () => {
    fetchRepositoriesMock.mockResolvedValue(page([PUBLIC], { incomplete: true }));
    renderDialog();

    expect(await screen.findByText(/more repositories than can be searched/)).toBeInTheDocument();
  });

  it('offers to install the app when it is installed nowhere, and checks again on request', async () => {
    fetchInstallationsMock.mockResolvedValue({ installations: [], installUrl: INSTALL_URL });
    renderDialog();

    const link = await screen.findByRole('link', { name: 'Install the GitHub App' });
    expect(link).toHaveAttribute('href', INSTALL_URL);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(fetchRepositoriesMock).not.toHaveBeenCalled();

    fetchInstallationsMock.mockResolvedValue({ installations: [OCTOCAT], installUrl: INSTALL_URL });
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));

    expect(
      await screen.findByRole('list', { name: 'Repositories you can connect' }),
    ).toBeInTheDocument();
  });

  it('links to the GitHub pages that change what the app can read', async () => {
    renderDialog();
    await screen.findByRole('list', { name: 'Repositories you can connect' });

    expect(
      screen.getByRole('link', { name: 'Change which repositories the app can read' }),
    ).toHaveAttribute('href', OCTOCAT.settingsUrl);
    expect(
      screen.getByRole('link', { name: 'install the app on another account' }),
    ).toHaveAttribute('href', INSTALL_URL);
  });

  it('warns about a suspended installation', async () => {
    fetchInstallationsMock.mockResolvedValue({
      installations: [{ ...OCTOCAT, suspended: true }],
      installUrl: INSTALL_URL,
    });
    renderDialog();

    expect(await screen.findByText(/suspended on GitHub/)).toBeInTheDocument();
  });

  it('explains a failure to load installations and offers to sign in again when GitHub access lapsed', async () => {
    fetchInstallationsMock.mockRejectedValue(
      new ApiClientError(
        'GITHUB_REAUTH_REQUIRED',
        'Your GitHub authorization has expired. Sign in again to continue.',
        { status: 401 },
      ),
    );
    renderDialog();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load your GitHub installations');
    expect(alert).toHaveTextContent('Your GitHub authorization has expired');
    expect(within(alert).getByRole('link', { name: 'Sign in again' })).toHaveAttribute(
      'href',
      '/api/v1/auth/github/login?returnTo=%2F',
    );
    expect(within(alert).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  it('shows why connecting failed and stays open', async () => {
    connectMock.mockRejectedValue(
      new ApiClientError('CONFLICT', 'This repository is already connected', { status: 409 }),
    );
    const { onClose } = renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Connect octocat/Hello-World' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not connect the repository');
    expect(alert).toHaveTextContent('This repository is already connected');
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('ConnectRepositoryDialog: by address', () => {
  async function openAddressTab() {
    const view = renderDialog();
    fireEvent.click(screen.getByRole('tab', { name: 'Public repository address' }));
    return { ...view, input: await screen.findByLabelText('Repository address') };
  }

  it('connects a public repository from its address', async () => {
    const { onClose, input } = await openAddressTab();

    fireEvent.change(input, { target: { value: ' https://github.com/octocat/Hello-World ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(connectMock.mock.calls[0]?.[0]).toEqual({
      url: 'https://github.com/octocat/Hello-World',
    });
  });

  it('keeps the button disabled while the field is empty', async () => {
    await openAddressTab();

    expect(screen.getByRole('button', { name: 'Connect' })).toBeDisabled();
  });

  it.each([
    'https://gitlab.com/octocat/Hello-World',
    'not an address',
    'https://github.com/octocat',
  ])(
    'points out that %j is not a GitHub repository address, without calling the API',
    async (value) => {
      const { input } = await openAddressTab();

      fireEvent.change(input, { target: { value } });
      fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

      expect(screen.getByText(/Enter a GitHub repository address/)).toBeInTheDocument();
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(connectMock).not.toHaveBeenCalled();

      fireEvent.change(input, { target: { value: 'octocat/Hello-World' } });
      expect(screen.queryByText(/Enter a GitHub repository address/)).not.toBeInTheDocument();
    },
  );

  it('shows the API’s explanation when the repository turns out to be private', async () => {
    connectMock.mockRejectedValue(
      new ApiClientError('VALIDATION_ERROR', 'Request validation failed', {
        status: 400,
        details: [
          {
            path: 'body.url',
            message:
              'This repository is private. Connect it from the list of repositories of your GitHub App installation instead.',
          },
        ],
      }),
    );
    const { onClose, input } = await openAddressTab();

    fireEvent.change(input, { target: { value: 'octocat/secret-plans' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('This repository is private.');
    expect(alert).not.toHaveTextContent('Request validation failed');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('clears an earlier error when the user switches tabs', async () => {
    connectMock.mockRejectedValue(
      new ApiClientError('NOT_FOUND', 'Repository not found, or you do not have access to it', {
        status: 404,
      }),
    );
    const { input } = await openAddressTab();
    fireEvent.change(input, { target: { value: 'nobody/nothing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Repository not found');

    fireEvent.click(screen.getByRole('tab', { name: 'From the GitHub App' }));

    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });
});
