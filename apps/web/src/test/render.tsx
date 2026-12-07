import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { createMemoryRouter, MemoryRouter, RouterProvider, type RouteObject } from 'react-router';
import { createQueryClient } from '../lib/queryClient';

/**
 * Renders a component inside a fresh TanStack Query client and a router, so links in it
 * work. Retries are disabled so a failing query reaches its error state immediately
 * instead of after the retry delay.
 */
export function renderWithQueryClient(ui: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>{ui}</MemoryRouter>
      </QueryClientProvider>,
    ),
  };
}

/**
 * Renders a set of routes at `initialPath` with an in-memory router and the application's
 * real query client configuration (retries off), for tests that involve navigation.
 * `initialState` is what the history entry of that first page carries.
 */
export function renderRoutes(routes: RouteObject[], initialPath: string, initialState?: unknown) {
  const queryClient = createQueryClient();
  queryClient.setDefaultOptions({
    queries: { ...queryClient.getDefaultOptions().queries, retry: false },
    mutations: { retry: false },
  });
  const router = createMemoryRouter(routes, {
    initialEntries: [
      initialState === undefined ? initialPath : { pathname: initialPath, state: initialState },
    ],
  });

  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  /** Current location as `pathname + search`. */
  const location = () => `${router.state.location.pathname}${router.state.location.search}`;
  return { queryClient, router, location };
}
