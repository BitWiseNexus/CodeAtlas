import { CHAT_MESSAGE_MAX_LENGTH, type ChatScope } from '@codeatlas/shared';
import { useId, useState, type FormEvent, type KeyboardEvent } from 'react';
import { scopeFromInput } from './labels';

interface QuestionFormProps {
  draft: string;
  onDraftChange: (draft: string) => void;
  /** The scope field as typed: a directory or file, empty for the whole repository. */
  scopeText: string;
  onScopeTextChange: (text: string) => void;
  /** An answer is being written: no new question until it ends, but it can be stopped. */
  answering: boolean;
  /** Why no question can be asked at all, if that is so. */
  disabledReason: string | null;
  onAsk: (content: string, scope: ChatScope | null) => void;
  onStop: () => void;
}

const FIELD_CLASS =
  'w-full rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-sm text-slate-100 placeholder:text-slate-500 focus-visible:outline-2 focus-visible:outline-sky-400 disabled:opacity-60';

/**
 * Where a question is typed, with the part of the repository it is about. Enter asks,
 * Shift+Enter starts a new line.
 */
export function QuestionForm({
  draft,
  onDraftChange,
  scopeText,
  onScopeTextChange,
  answering,
  disabledReason,
  onAsk,
  onStop,
}: QuestionFormProps) {
  const ids = { question: useId(), scope: useId(), hint: useId() };
  const [invalidScope, setInvalidScope] = useState(false);
  const blocked = disabledReason !== null;
  const canAsk = !blocked && !answering && draft.trim() !== '';

  function ask() {
    if (!canAsk) {
      return;
    }
    const scope = scopeFromInput(scopeText);
    if (scope === undefined) {
      setInvalidScope(true);
      return;
    }
    setInvalidScope(false);
    onAsk(draft.trim(), scope);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    ask();
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      ask();
    }
  }

  return (
    <form
      aria-label="Ask a question"
      onSubmit={submit}
      className="space-y-2 rounded-lg border border-slate-800 bg-slate-900/50 p-3"
    >
      <label htmlFor={ids.question} className="sr-only">
        Your question
      </label>
      <textarea
        id={ids.question}
        value={draft}
        rows={3}
        maxLength={CHAT_MESSAGE_MAX_LENGTH}
        disabled={blocked}
        aria-describedby={ids.hint}
        placeholder={blocked ? '' : 'Ask about this repository, e.g. “How is a session renewed?”'}
        onChange={(event) => {
          onDraftChange(event.target.value);
        }}
        onKeyDown={onKeyDown}
        className={`${FIELD_CLASS} resize-y`}
      />
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-48 flex-1">
          <label htmlFor={ids.scope} className="mb-1 block text-xs font-medium text-slate-400">
            Only in (directory or file)
          </label>
          <input
            id={ids.scope}
            type="text"
            value={scopeText}
            maxLength={1024}
            autoComplete="off"
            spellCheck={false}
            disabled={blocked}
            placeholder="The whole repository"
            onChange={(event) => {
              onScopeTextChange(event.target.value);
              setInvalidScope(false);
            }}
            className={`${FIELD_CLASS} font-mono`}
          />
        </div>
        {answering ? (
          <button
            type="button"
            onClick={onStop}
            className="rounded-md border border-slate-500 px-4 py-1.5 text-sm font-medium text-slate-100 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
          >
            Stop
          </button>
        ) : (
          <button
            type="submit"
            disabled={!canAsk}
            className="rounded-md bg-slate-100 px-4 py-1.5 text-sm font-medium text-slate-900 hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Ask
          </button>
        )}
      </div>
      <p id={ids.hint} className="text-xs text-slate-500">
        {disabledReason ??
          'Enter asks, Shift+Enter starts a new line. Answers cite the code they rely on.'}
      </p>
      {invalidScope ? (
        <p role="alert" className="text-sm text-red-300">
          The scope must be a path inside the repository, such as src/auth.
        </p>
      ) : null}
    </form>
  );
}
