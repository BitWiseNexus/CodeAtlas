import { fireEvent, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchCurrentUser } from '../lib/api/auth';
import { ApiClientError } from '../lib/api/client';
import { fetchHealth } from '../lib/api/health';
import { renderWithQueryClient } from '../test/render';
import { HomePage } from './HomePage';

vi.mock('../lib/api/health');
vi.mock('../lib/api/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/auth')>()),
  fetchCurrentUser: vi.fn(),
}));

const fetchHealthMock = vi.mocked(fetchHealth);
const fetchCurrentUserMock = vi.mocked(fetchCurrentUser);

beforeEach(() => {
  fetchHealthMock.mockReset();
  fetchCurrentUserMock.mockReset();
  fetchCurrentUserMock.mockResolvedValue({
    id: 'u1',
    login: 'octocat',
    name: null,
    avatarUrl: null,
  });
});

describe('HomePage', () => {
  it('shows a checking state, then the API version when the health check succeeds', async () => {
    fetchHealthMock.mockResolvedValue({ status: 'ok', version: '1.2.3' });

    renderWithQueryClient(<HomePage />);

    expect(screen.getByRole('heading', { name: 'CodeAtlas' })).toBeInTheDocument();
    expect(screen.getByText('Checking API…')).toBeInTheDocument();
    expect(await screen.findByText('API online · v1.2.3')).toBeInTheDocument();
  });

  it('shows the signed-in user with a sign-out button', async () => {
    fetchHealthMock.mockResolvedValue({ status: 'ok', version: '1.2.3' });

    renderWithQueryClient(<HomePage />);

    expect(await screen.findByText('octocat')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  });

  it('shows a readable error when the API is down', async () => {
    fetchHealthMock.mockRejectedValue(
      new ApiClientError(
        'NETWORK_ERROR',
        'Cannot reach the CodeAtlas API. Check that it is running, then try again.',
      ),
    );

    renderWithQueryClient(<HomePage />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The API is not responding');
    expect(alert).toHaveTextContent('Cannot reach the CodeAtlas API');
    expect(screen.queryByText(/API online/)).not.toBeInTheDocument();
  });

  it('checks again when "Try again" is clicked and recovers once the API is back', async () => {
    fetchHealthMock.mockRejectedValueOnce(new ApiClientError('NETWORK_ERROR', 'Cannot reach it.'));
    fetchHealthMock.mockResolvedValueOnce({ status: 'ok', version: '2.0.0' });

    renderWithQueryClient(<HomePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('API online · v2.0.0')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(fetchHealthMock).toHaveBeenCalledTimes(2);
  });
});
