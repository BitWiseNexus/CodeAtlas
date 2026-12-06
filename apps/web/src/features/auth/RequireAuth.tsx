import { Navigate, Outlet, useLocation } from 'react-router';
import { ErrorMessage } from '../../components/ErrorMessage';
import { useCurrentUser } from './useCurrentUser';

/**
 * Route guard: renders the nested routes only for a signed-in user. Anyone else is sent to
 * the login page, which brings them back to the page they asked for after signing in.
 */
export function RequireAuth() {
  const user = useCurrentUser();
  const location = useLocation();

  if (user.isPending) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-950 text-slate-400">
        <p role="status">Checking your session…</p>
      </main>
    );
  }

  if (user.isError) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-950 px-6">
        <ErrorMessage
          title="Could not check whether you are signed in"
          error={user.error}
          onRetry={() => void user.refetch()}
        />
      </main>
    );
  }

  if (user.data === null) {
    const requested = `${location.pathname}${location.search}`;
    const target =
      requested === '/' ? '/login' : `/login?returnTo=${encodeURIComponent(requested)}`;
    return <Navigate to={target} replace />;
  }

  return <Outlet />;
}
