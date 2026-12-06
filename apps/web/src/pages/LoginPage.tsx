import { loginErrorCodeSchema, returnToSchema, type LoginErrorCode } from '@codeatlas/shared';
import { Navigate, useSearchParams } from 'react-router';
import { ErrorMessage } from '../components/ErrorMessage';
import { useCurrentUser } from '../features/auth/useCurrentUser';
import { loginUrl } from '../lib/api/auth';

const LOGIN_ERROR_MESSAGES: Record<LoginErrorCode, string> = {
  access_denied: 'You cancelled the authorization on GitHub. Sign in again when you are ready.',
  invalid_state:
    'That sign-in attempt expired or was started in a different browser. Please try again.',
  github_unavailable: 'GitHub could not be reached. Please try again in a moment.',
  login_failed: 'Sign-in failed. Please try again.',
};

/** Message for the `error` query parameter. Unknown values get the generic message. */
function loginErrorMessage(code: string | null): string | null {
  if (code === null) {
    return null;
  }
  const parsed = loginErrorCodeSchema.safeParse(code);
  return LOGIN_ERROR_MESSAGES[parsed.success ? parsed.data : 'login_failed'];
}

export function LoginPage() {
  const [params] = useSearchParams();
  const user = useCurrentUser();

  // Only a plain path inside this app is honoured, here and again on the server.
  const requested = returnToSchema.safeParse(params.get('returnTo'));
  const returnTo = requested.success ? requested.data : undefined;
  const errorMessage = loginErrorMessage(params.get('error'));

  if (user.data) {
    return <Navigate to={returnTo ?? '/'} replace />;
  }

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-6 bg-slate-950 px-6 text-slate-100">
      <div className="text-center">
        <h1 className="text-4xl font-semibold tracking-tight">CodeAtlas</h1>
        <p className="mt-2 text-slate-400">AI-powered GitHub repository intelligence</p>
      </div>

      {errorMessage ? (
        <p
          role="alert"
          className="max-w-md rounded-lg border border-amber-700 bg-amber-950 px-4 py-3 text-sm text-amber-100"
        >
          {errorMessage}
        </p>
      ) : null}

      {user.isPending ? (
        <p role="status" className="text-sm text-slate-400">
          Checking your session…
        </p>
      ) : null}

      {user.isError ? (
        <ErrorMessage
          title="Could not check whether you are signed in"
          error={user.error}
          onRetry={() => void user.refetch()}
        />
      ) : null}

      {user.isPending ? null : (
        <a
          href={loginUrl(returnTo)}
          className="rounded-md bg-slate-100 px-5 py-2.5 font-medium text-slate-900 hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
        >
          Sign in with GitHub
        </a>
      )}

      <p className="max-w-sm text-center text-xs text-slate-500">
        CodeAtlas asks GitHub for read-only access and never changes your repositories.
      </p>
    </main>
  );
}
