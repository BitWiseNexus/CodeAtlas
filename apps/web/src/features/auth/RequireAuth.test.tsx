import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchCurrentUser } from '../../lib/api/auth';
import { ApiClientError } from '../../lib/api/client';
import { renderRoutes } from '../../test/render';
import { RequireAuth } from './RequireAuth';

vi.mock('../../lib/api/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api/auth')>()),
  fetchCurrentUser: vi.fn(),
}));

const fetchCurrentUserMock = vi.mocked(fetchCurrentUser);

const USER = { id: 'u1', login: 'octocat', name: null, avatarUrl: null };

const routes = [
  { path: '/login', element: <p>Login page</p> },
  {
    element: <RequireAuth />,
    children: [
      { path: '/', element: <p>Home (private)</p> },
      { path: '/repos/:id', element: <p>Repository (private)</p> },
    ],
  },
];

beforeEach(() => {
  fetchCurrentUserMock.mockReset();
});

describe('RequireAuth', () => {
  it('shows the page to a signed-in user', async () => {
    fetchCurrentUserMock.mockResolvedValue(USER);

    const { location } = renderRoutes(routes, '/repos/42');

    expect(screen.getByRole('status')).toHaveTextContent('Checking your session…');
    expect(await screen.findByText('Repository (private)')).toBeInTheDocument();
    expect(location()).toBe('/repos/42');
  });

  it('sends a signed-out visitor to the login page and remembers where they were going', async () => {
    fetchCurrentUserMock.mockResolvedValue(null);

    const { location } = renderRoutes(routes, '/repos/42?tab=files');

    expect(await screen.findByText('Login page')).toBeInTheDocument();
    expect(location()).toBe('/login?returnTo=%2Frepos%2F42%3Ftab%3Dfiles');
    expect(screen.queryByText('Repository (private)')).not.toBeInTheDocument();
  });

  it('omits returnTo when the visitor was heading for the home page', async () => {
    fetchCurrentUserMock.mockResolvedValue(null);

    const { location } = renderRoutes(routes, '/');

    await screen.findByText('Login page');
    expect(location()).toBe('/login');
  });

  it('never shows the private page while the session is unknown', () => {
    fetchCurrentUserMock.mockReturnValue(new Promise(() => undefined));

    renderRoutes(routes, '/');

    expect(screen.queryByText('Home (private)')).not.toBeInTheDocument();
  });

  it('shows an error with a retry, not the login page, when the API cannot be reached', async () => {
    fetchCurrentUserMock.mockRejectedValueOnce(
      new ApiClientError('NETWORK_ERROR', 'Cannot reach the CodeAtlas API.'),
    );
    fetchCurrentUserMock.mockResolvedValueOnce(USER);

    const { location } = renderRoutes(routes, '/');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Cannot reach the CodeAtlas API.');
    expect(location()).toBe('/');

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Home (private)')).toBeInTheDocument();
  });

  it('redirects to the login page as soon as any request reports that the session ended', async () => {
    fetchCurrentUserMock.mockResolvedValue(USER);
    const { queryClient, location } = renderRoutes(routes, '/repos/42');
    await screen.findByText('Repository (private)');

    await queryClient
      .fetchQuery({
        queryKey: ['repository', '42'],
        queryFn: () =>
          Promise.reject(new ApiClientError('UNAUTHENTICATED', 'Sign in', { status: 401 })),
      })
      .catch(() => undefined);

    await waitFor(() => {
      expect(location()).toBe('/login?returnTo=%2Frepos%2F42');
    });
  });
});
