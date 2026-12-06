import { screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchCurrentUser } from '../lib/api/auth';
import { ApiClientError } from '../lib/api/client';
import { renderRoutes } from '../test/render';
import { LoginPage } from './LoginPage';

vi.mock('../lib/api/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/auth')>()),
  fetchCurrentUser: vi.fn(),
}));

const fetchCurrentUserMock = vi.mocked(fetchCurrentUser);

const USER = { id: 'u1', login: 'octocat', name: null, avatarUrl: null };

const routes = [
  { path: '/login', element: <LoginPage /> },
  { path: '/', element: <p>Home</p> },
  { path: '/repos/:id', element: <p>Repository</p> },
];

beforeEach(() => {
  fetchCurrentUserMock.mockReset();
  fetchCurrentUserMock.mockResolvedValue(null);
});

async function signInLink() {
  return screen.findByRole('link', { name: 'Sign in with GitHub' });
}

describe('LoginPage', () => {
  it('offers a link that starts the GitHub sign-in on the API', async () => {
    renderRoutes(routes, '/login');

    expect(await signInLink()).toHaveAttribute('href', '/api/v1/auth/github/login');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('passes on the page to return to', async () => {
    renderRoutes(routes, '/login?returnTo=%2Frepos%2F42%3Ftab%3Dfiles');

    expect(await signInLink()).toHaveAttribute(
      'href',
      '/api/v1/auth/github/login?returnTo=%2Frepos%2F42%3Ftab%3Dfiles',
    );
  });

  it.each(['https://evil.example', '//evil.example', '/\\evil.example', 'repos', '/api/v1/x'])(
    'drops the unsafe returnTo %j',
    async (returnTo) => {
      renderRoutes(routes, `/login?returnTo=${encodeURIComponent(returnTo)}`);

      expect(await signInLink()).toHaveAttribute('href', '/api/v1/auth/github/login');
    },
  );

  it.each([
    ['access_denied', /cancelled the authorization on GitHub/],
    ['invalid_state', /expired or was started in a different browser/],
    ['github_unavailable', /GitHub could not be reached/],
    ['login_failed', /Sign-in failed/],
  ])('explains the %s error', async (code, message) => {
    renderRoutes(routes, `/login?error=${code}`);

    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(await signInLink()).toBeInTheDocument();
  });

  it('shows a generic message for an unknown error code and never echoes it', async () => {
    renderRoutes(routes, `/login?error=${encodeURIComponent('<img src=x onerror=alert(1)>')}`);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Sign-in failed. Please try again.');
    expect(document.body.innerHTML).not.toContain('onerror');
  });

  it('sends an already signed-in user straight to the home page', async () => {
    fetchCurrentUserMock.mockResolvedValue(USER);

    const { location } = renderRoutes(routes, '/login');

    expect(await screen.findByText('Home')).toBeInTheDocument();
    expect(location()).toBe('/');
  });

  it('sends an already signed-in user to the page they asked for', async () => {
    fetchCurrentUserMock.mockResolvedValue(USER);

    const { location } = renderRoutes(routes, '/login?returnTo=%2Frepos%2F42');

    expect(await screen.findByText('Repository')).toBeInTheDocument();
    expect(location()).toBe('/repos/42');
  });

  it('hides the link while the session is being checked', () => {
    fetchCurrentUserMock.mockReturnValue(new Promise(() => undefined));

    renderRoutes(routes, '/login');

    expect(screen.getByRole('status')).toHaveTextContent('Checking your session…');
    expect(screen.queryByRole('link', { name: 'Sign in with GitHub' })).not.toBeInTheDocument();
  });

  it('still offers sign-in, with an explanation, when the API cannot be reached', async () => {
    fetchCurrentUserMock.mockRejectedValue(
      new ApiClientError('NETWORK_ERROR', 'Cannot reach the CodeAtlas API.'),
    );

    renderRoutes(routes, '/login');

    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot reach the CodeAtlas API.');
    expect(await signInLink()).toBeInTheDocument();
  });
});
