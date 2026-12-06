import { parseGithubRepositoryUrl } from '@codeatlas/shared';
import { useId, useState, type FormEvent } from 'react';

interface PublicUrlFormProps {
  onSubmit: (url: string) => void;
  /** True while a connect request is running. */
  busy: boolean;
}

/** Connects a public repository from its address, without the GitHub App being installed on it. */
export function PublicUrlForm({ onSubmit, busy }: PublicUrlFormProps) {
  const inputId = useId();
  const hintId = useId();
  const [url, setUrl] = useState('');
  const [invalid, setInvalid] = useState(false);

  function submit(event: FormEvent): void {
    event.preventDefault();
    // The same check the API applies, so an obvious mistake needs no round trip.
    if (parseGithubRepositoryUrl(url) === null) {
      setInvalid(true);
      return;
    }
    onSubmit(url.trim());
  }

  return (
    <form onSubmit={submit} noValidate className="space-y-3 text-sm">
      <div className="flex flex-col gap-1">
        <label htmlFor={inputId} className="text-slate-300">
          Repository address
        </label>
        <input
          id={inputId}
          type="text"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          value={url}
          maxLength={300}
          placeholder="https://github.com/owner/name"
          aria-invalid={invalid}
          aria-describedby={hintId}
          onChange={(event) => {
            setUrl(event.target.value);
            setInvalid(false);
          }}
          className="rounded-md border border-slate-600 bg-slate-950 px-2 py-1.5 text-slate-100 placeholder:text-slate-500"
        />
        <p id={hintId} className={invalid ? 'text-red-300' : 'text-xs text-slate-400'}>
          {invalid
            ? 'Enter a GitHub repository address such as https://github.com/owner/name.'
            : 'Only public repositories can be connected by address. For a private one, use the GitHub App tab.'}
        </p>
      </div>
      <button
        type="submit"
        disabled={busy || url.trim() === ''}
        className="rounded-md bg-slate-100 px-4 py-2 font-medium text-slate-900 hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 disabled:opacity-50"
      >
        {busy ? 'Connecting…' : 'Connect'}
      </button>
    </form>
  );
}
