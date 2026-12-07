import { CHAT_TITLE_MAX_LENGTH, type ChatSession } from '@codeatlas/shared';
import { useId, useState, type FormEvent } from 'react';
import { ErrorMessage } from '../../components/ErrorMessage';
import { Modal } from '../../components/Modal';
import { useDeleteChatSession, useRenameChatSession } from './queries';

const SMALL_BUTTON_CLASS =
  'rounded-md border border-slate-600 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 disabled:opacity-50';

interface SessionHeaderProps {
  repositoryId: string;
  session: ChatSession;
  /** Called once the session is deleted. */
  onDeleted: () => void;
  /** An answer is being written in it: it cannot be deleted meanwhile. */
  answering: boolean;
}

/** The open chat's title and scope, with renaming and deleting. */
export function SessionHeader({ repositoryId, session, onDeleted, answering }: SessionHeaderProps) {
  const rename = useRenameChatSession(repositoryId);
  const remove = useDeleteChatSession(repositoryId);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(session.title);
  const [confirming, setConfirming] = useState(false);
  const titleId = useId();

  function save(event: FormEvent) {
    event.preventDefault();
    const next = title.trim();
    if (next === '' || next === session.title) {
      setEditing(false);
      return;
    }
    rename.mutate(
      { sessionId: session.id, title: next },
      {
        onSuccess: () => {
          setEditing(false);
        },
      },
    );
  }

  return (
    <div className="space-y-2 border-b border-slate-800 pb-3">
      {editing ? (
        <form
          onSubmit={save}
          className="flex flex-wrap items-center gap-2"
          aria-label="Rename chat"
        >
          <label htmlFor={titleId} className="sr-only">
            Title
          </label>
          <input
            id={titleId}
            value={title}
            maxLength={CHAT_TITLE_MAX_LENGTH}
            autoComplete="off"
            // The user has just asked to edit it.
            autoFocus
            onChange={(event) => {
              setTitle(event.target.value);
            }}
            className="min-w-48 flex-1 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-sm text-slate-100 focus-visible:outline-2 focus-visible:outline-sky-400"
          />
          <button type="submit" disabled={rename.isPending} className={SMALL_BUTTON_CLASS}>
            {rename.isPending ? 'Saving…' : 'Save'}
          </button>
          <button
            type="button"
            onClick={() => {
              setEditing(false);
              setTitle(session.title);
              rename.reset();
            }}
            className={SMALL_BUTTON_CLASS}
          >
            Cancel
          </button>
        </form>
      ) : (
        <div className="flex flex-wrap items-start gap-2">
          <h2 className="min-w-0 flex-1 text-lg font-medium break-words">{session.title}</h2>
          <button
            type="button"
            onClick={() => {
              setTitle(session.title);
              setEditing(true);
            }}
            className={SMALL_BUTTON_CLASS}
          >
            Rename
          </button>
          <button
            type="button"
            disabled={answering}
            onClick={() => {
              setConfirming(true);
            }}
            className={SMALL_BUTTON_CLASS}
          >
            Delete
          </button>
        </div>
      )}
      {rename.isError ? (
        <ErrorMessage title="Could not rename the chat" error={rename.error} />
      ) : null}
      {session.scope !== null ? (
        <p className="text-xs text-slate-400">
          Looks only at <span className="font-mono text-slate-300">{session.scope.pathPrefix}</span>
        </p>
      ) : null}

      {confirming ? (
        <Modal
          title="Delete this chat?"
          onClose={() => {
            setConfirming(false);
            remove.reset();
          }}
        >
          <div className="space-y-4 text-sm">
            <p>
              “{session.title}” and all of its questions and answers will be deleted. This cannot be
              undone.
            </p>
            {remove.isError ? (
              <ErrorMessage title="Could not delete the chat" error={remove.error} />
            ) : null}
            <div className="flex justify-end gap-3">
              <button
                type="button"
                onClick={() => {
                  setConfirming(false);
                  remove.reset();
                }}
                className="rounded-md border border-slate-600 px-4 py-2 text-slate-100 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
              >
                Keep it
              </button>
              <button
                type="button"
                disabled={remove.isPending}
                onClick={() => {
                  remove.mutate(session.id, { onSuccess: onDeleted });
                }}
                className="rounded-md bg-red-700 px-4 py-2 font-medium text-white hover:bg-red-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-400 disabled:opacity-50"
              >
                {remove.isPending ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
