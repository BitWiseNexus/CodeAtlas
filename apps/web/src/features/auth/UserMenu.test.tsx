import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { currentUserQueryKey, fetchCurrentUser, logout } from '../../lib/api/auth';
import { ApiClientError } from '../../lib/api/client';
import { renderRoutes } from '../../test/render';
import { RequireAuth } from './RequireAuth';
import { UserMenu } from './UserMenu';

vi.mock('../../lib/api/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api/auth')>()),
  fetchCurrentUser: vi.fn(),
  logout: vi.fn(),
}));

const fetchCurrentUserMock = vi.mocked(fetchCurrentUser);
const logoutMock = vi.mocked(logout);

const USER = {
  id: 'u1',
  login: 'octocat',
  name: 'The Octocat',
  avatarUrl: 'https://avatars.githubusercontent.com/u/583231',
};

const routes = [
  { path: '/login', element: <p>Login page</p> },
  { element: <RequireAuth />, children: [{ path: '/', element: <UserMenu /> }] },
];

beforeEach(() => {
  fetchCurrentUserMock.mockReset();
  logoutMock.mockReset();
  fetchCurrentUserMock.mockResolvedValue(USER);
});

describe('UserMenu', () => {
  it('shows who is signed in', async () => {
    renderRoutes(routes, '/');

    expect(await screen.findByText('octocat')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled();
    expect(document.querySelector('img')).toHaveAttribute('src', USER.avatarUrl);
  });

  it('signs out, clears cached data and returns to the login page', async () => {
    logoutMock.mockResolvedValue(undefined);
    const { queryClient, location } = renderRoutes(routes, '/');
    queryClient.setQueryData(['repositories'], [{ name: 'private-repo' }]);

    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));

    expect(await screen.findByText('Login page')).toBeInTheDocument();
    expect(location()).toBe('/login');
    expect(logoutMock).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(currentUserQueryKey)).toBeNull();
    expect(queryClient.getQueryData(['repositories'])).toBeUndefined();
  });

  it('stays signed in and explains when signing out fails', async () => {
    logoutMock.mockRejectedValue(new ApiClientError('NETWORK_ERROR', 'Cannot reach the API.'));
    const { location } = renderRoutes(routes, '/');

    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not sign out');
    expect(alert).toHaveTextContent('Cannot reach the API.');
    expect(location()).toBe('/');
    expect(screen.getByText('octocat')).toBeInTheDocument();
  });

  it('goes to the login page when the session had already ended', async () => {
    logoutMock.mockRejectedValue(
      new ApiClientError('UNAUTHENTICATED', 'Sign in to continue', { status: 401 }),
    );
    const { location } = renderRoutes(routes, '/');

    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));

    await waitFor(() => {
      expect(location()).toBe('/login');
    });
  });
});
