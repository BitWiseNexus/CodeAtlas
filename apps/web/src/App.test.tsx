import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { fetchCurrentUser } from './lib/api/auth';
import { fetchRepositories } from './lib/api/repositories';

vi.mock('./lib/api/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/api/auth')>()),
  fetchCurrentUser: vi.fn(),
}));
vi.mock('./lib/api/repositories', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/api/repositories')>()),
  fetchRepositories: vi.fn(),
}));

const fetchCurrentUserMock = vi.mocked(fetchCurrentUser);
const fetchRepositoriesMock = vi.mocked(fetchRepositories);

beforeEach(() => {
  fetchCurrentUserMock.mockReset();
  fetchRepositoriesMock.mockReset();
  fetchRepositoriesMock.mockResolvedValue([]);
  window.history.replaceState(null, '', '/');
});

describe('App', () => {
  it('takes a signed-in user from the home address to their repositories', async () => {
    fetchCurrentUserMock.mockResolvedValue({
      id: 'u1',
      login: 'octocat',
      name: null,
      avatarUrl: null,
    });

    render(<App />);

    expect(await screen.findByRole('heading', { name: 'Repositories' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/repos');
    // The shared frame: product name linking home, and who is signed in.
    expect(screen.getByRole('link', { name: 'CodeAtlas' })).toHaveAttribute('href', '/repos');
    expect(screen.getByText('octocat')).toBeInTheDocument();
    expect(await screen.findByText('No repositories connected yet.')).toBeInTheDocument();
  });

  it('sends a signed-out visitor to the login page and loads no repositories', async () => {
    fetchCurrentUserMock.mockResolvedValue(null);

    render(<App />);

    expect(await screen.findByRole('link', { name: 'Sign in with GitHub' })).toBeInTheDocument();
    await waitFor(() => {
      expect(window.location.pathname).toBe('/login');
    });
    expect(fetchRepositoriesMock).not.toHaveBeenCalled();
  });
});
