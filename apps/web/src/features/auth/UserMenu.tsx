import { ErrorMessage } from '../../components/ErrorMessage';
import { useCurrentUser } from './useCurrentUser';
import { useLogout } from './useLogout';

/** Shows who is signed in, with a sign-out button. Renders nothing while signed out. */
export function UserMenu() {
  const user = useCurrentUser();
  const logout = useLogout();

  if (!user.data) {
    return null;
  }

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex items-center gap-3 text-sm text-slate-300">
        {user.data.avatarUrl ? (
          <img
            src={user.data.avatarUrl}
            alt=""
            width={28}
            height={28}
            referrerPolicy="no-referrer"
            className="h-7 w-7 rounded-full border border-slate-700"
          />
        ) : null}
        <span>
          Signed in as <span className="font-medium text-slate-100">{user.data.login}</span>
        </span>
        <button
          type="button"
          onClick={() => {
            logout.mutate();
          }}
          disabled={logout.isPending}
          className="rounded-md border border-slate-700 px-3 py-1 text-slate-200 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 disabled:opacity-60"
        >
          {logout.isPending ? 'Signing out…' : 'Sign out'}
        </button>
      </div>
      {logout.isError ? <ErrorMessage title="Could not sign out" error={logout.error} /> : null}
    </div>
  );
}
