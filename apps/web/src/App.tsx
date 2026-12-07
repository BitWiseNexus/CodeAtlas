import { QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { createBrowserRouter, Navigate, RouterProvider, type RouteObject } from 'react-router';
import { AppLayout } from './components/AppLayout';
import { RequireAuth } from './features/auth/RequireAuth';
import { createQueryClient } from './lib/queryClient';
import { FilesPage } from './pages/FilesPage';
import { LoginPage } from './pages/LoginPage';
import { NotFoundPage } from './pages/NotFoundPage';
import { RepositoriesPage } from './pages/RepositoriesPage';
import { RepositoryPage } from './pages/RepositoryPage';
import { SearchPage } from './pages/SearchPage';

/** Every page except the login page requires a signed-in user. */
const routes: RouteObject[] = [
  { path: '/login', element: <LoginPage /> },
  {
    element: <RequireAuth />,
    children: [
      {
        element: <AppLayout />,
        children: [
          // The list of repositories is the home page.
          { path: '/', element: <Navigate to="/repos" replace /> },
          { path: '/repos', element: <RepositoriesPage /> },
          { path: '/repos/:repositoryId', element: <RepositoryPage /> },
          { path: '/repos/:repositoryId/search', element: <SearchPage /> },
        ],
      },
      {
        element: <AppLayout wide />,
        children: [{ path: '/repos/:repositoryId/files', element: <FilesPage /> }],
      },
    ],
  },
  { path: '*', element: <NotFoundPage /> },
];

const router = createBrowserRouter(routes);

export function App() {
  // Created once per mounted app, so cached data never leaks between test renders.
  const [queryClient] = useState(createQueryClient);

  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}
