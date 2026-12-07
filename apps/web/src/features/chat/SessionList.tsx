import { Link } from 'react-router';
import { ErrorMessage } from '../../components/ErrorMessage';
import { formatDateTime } from '../indexing/labels';
import { useChatSessions } from './queries';

interface SessionListProps {
  repositoryId: string;
  /** The open session; `null` for a new chat. */
  activeSessionId: string | null;
}

/** The user's chats about the repository, most recently used first, and a way to start one. */
export function SessionList({ repositoryId, activeSessionId }: SessionListProps) {
  const sessions = useChatSessions(repositoryId, true);
  const items = sessions.data?.pages.flatMap((page) => page.data) ?? [];
  const base = `/repos/${repositoryId}/chat`;

  return (
    <nav aria-label="Chats" className="space-y-3">
      <Link
        to={base}
        aria-current={activeSessionId === null ? 'page' : undefined}
        className="block rounded-md border border-slate-600 px-3 py-1.5 text-center text-sm font-medium text-slate-100 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
      >
        New chat
      </Link>

      {sessions.isPending ? (
        <p role="status" className="text-xs text-slate-400">
          Loading chats…
        </p>
      ) : null}
      {sessions.isError ? (
        <ErrorMessage
          title="Could not load your chats"
          error={sessions.error}
          onRetry={() => void sessions.refetch()}
        />
      ) : null}
      {sessions.isSuccess && items.length === 0 ? (
        <p className="text-xs text-slate-400">No chats yet.</p>
      ) : null}

      {items.length > 0 ? (
        <ul className="space-y-1">
          {items.map((session) => {
            const active = session.id === activeSessionId;
            return (
              <li key={session.id}>
                <Link
                  to={`${base}/${session.id}`}
                  aria-current={active ? 'page' : undefined}
                  className={`block rounded-md px-3 py-1.5 focus-visible:outline-2 focus-visible:outline-sky-400 ${
                    active ? 'bg-slate-800 text-slate-100' : 'text-slate-300 hover:bg-slate-900'
                  }`}
                >
                  <span className="block truncate text-sm">{session.title}</span>
                  <span className="block text-[11px] text-slate-500">
                    {formatDateTime(session.updatedAt)}
                    {session.scope !== null ? ` · ${session.scope.pathPrefix}` : ''}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      ) : null}

      {sessions.hasNextPage ? (
        <button
          type="button"
          disabled={sessions.isFetchingNextPage}
          onClick={() => void sessions.fetchNextPage()}
          className="text-xs text-sky-400 underline-offset-4 hover:underline disabled:opacity-50"
        >
          {sessions.isFetchingNextPage ? 'Loading…' : 'Show older chats'}
        </button>
      ) : null}
    </nav>
  );
}
