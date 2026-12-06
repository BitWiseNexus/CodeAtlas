import type { ConnectableRepository } from '@codeatlas/shared';
import { useState, type FormEvent } from 'react';
import { ErrorMessage } from '../../components/ErrorMessage';
import { useInstallationRepositories, useInstallations } from './queries';

const LINK_CLASS = 'text-sky-400 underline underline-offset-4 hover:text-sky-300';
const BUTTON_CLASS =
  'rounded-md border border-slate-600 px-3 py-1 text-sm text-slate-100 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 disabled:opacity-50';

interface InstallationRepositoryPickerProps {
  /** Called with the repository to connect and the installation that grants it. */
  onPick: (repository: ConnectableRepository, installationId: string) => void;
  /** True while a connect request is running; disables the buttons. */
  busy: boolean;
}

/**
 * Lets the user choose a repository from the accounts where the GitHub App is installed:
 * an account selector, a name search, and a paged list.
 */
export function InstallationRepositoryPicker({ onPick, busy }: InstallationRepositoryPickerProps) {
  const installations = useInstallations();
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [searchText, setSearchText] = useState('');
  const [search, setSearch] = useState({ q: '', page: 1 });

  const list = installations.data?.installations ?? [];
  // Until the user picks one, the first installation is shown.
  const installation = list.find((item) => item.id === chosenId) ?? list[0] ?? null;
  const repositories = useInstallationRepositories(installation?.id ?? null, search);

  if (installations.isPending) {
    return (
      <p role="status" className="text-sm text-slate-400">
        Loading your GitHub installations…
      </p>
    );
  }

  if (installations.isError) {
    return (
      <ErrorMessage
        title="Could not load your GitHub installations"
        error={installations.error}
        onRetry={() => void installations.refetch()}
      />
    );
  }

  const { installUrl } = installations.data;

  if (installation === null) {
    return (
      <div className="space-y-3 text-sm text-slate-300">
        <p>
          The CodeAtlas GitHub App is not installed on any account you can access yet. Install it on
          GitHub and choose the repositories it may read, then come back here.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <a href={installUrl} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
            Install the GitHub App
          </a>
          <button
            type="button"
            onClick={() => void installations.refetch()}
            disabled={installations.isFetching}
            className={BUTTON_CLASS}
          >
            {installations.isFetching ? 'Checking…' : 'Check again'}
          </button>
        </div>
      </div>
    );
  }

  function submitSearch(event: FormEvent): void {
    event.preventDefault();
    setSearch({ q: searchText.trim(), page: 1 });
  }

  const page = repositories.data;

  return (
    <div className="space-y-4 text-sm">
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-slate-300">
          Account
          <select
            value={installation.id}
            onChange={(event) => {
              setChosenId(event.target.value);
              setSearchText('');
              setSearch({ q: '', page: 1 });
            }}
            className="rounded-md border border-slate-600 bg-slate-950 px-2 py-1.5 text-slate-100"
          >
            {list.map((item) => (
              <option key={item.id} value={item.id}>
                {item.accountLogin}
              </option>
            ))}
          </select>
        </label>

        <form onSubmit={submitSearch} className="flex flex-1 items-end gap-2">
          <label className="flex flex-1 flex-col gap-1 text-slate-300">
            Find by name
            <input
              type="search"
              value={searchText}
              maxLength={100}
              onChange={(event) => {
                setSearchText(event.target.value);
              }}
              className="rounded-md border border-slate-600 bg-slate-950 px-2 py-1.5 text-slate-100"
            />
          </label>
          <button type="submit" className={BUTTON_CLASS}>
            Search
          </button>
        </form>
      </div>

      {installation.suspended ? (
        <p role="status" className="text-amber-300">
          This installation is suspended on GitHub, so its repositories cannot be read.
        </p>
      ) : null}

      {repositories.isPending ? (
        <p role="status" className="text-slate-400">
          Loading repositories…
        </p>
      ) : null}

      {repositories.isError ? (
        <ErrorMessage
          title="Could not load the repositories of this account"
          error={repositories.error}
          onRetry={() => void repositories.refetch()}
        />
      ) : null}

      {page ? (
        <>
          {page.data.length === 0 ? (
            <p className="text-slate-400">
              {search.q === ''
                ? 'This installation has no repositories you can access.'
                : `No repository name contains “${search.q}”.`}
            </p>
          ) : (
            <ul
              aria-label="Repositories you can connect"
              className="divide-y divide-slate-800 rounded-lg border border-slate-800"
            >
              {page.data.map((repository) => (
                <li
                  key={repository.githubRepoId}
                  className="flex items-center justify-between gap-3 px-3 py-2"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium text-slate-100">
                      {repository.fullName}
                      {repository.isPrivate ? (
                        <span className="ml-2 rounded-full border border-slate-600 px-2 py-0.5 text-xs font-normal text-slate-300">
                          Private
                        </span>
                      ) : null}
                    </p>
                    {repository.description ? (
                      <p className="truncate text-xs text-slate-400">{repository.description}</p>
                    ) : null}
                  </div>
                  {repository.connectedRepositoryId === null ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        onPick(repository, installation.id);
                      }}
                      aria-label={`Connect ${repository.fullName}`}
                      className={BUTTON_CLASS}
                    >
                      Connect
                    </button>
                  ) : (
                    <span className="text-xs text-emerald-400">Connected</span>
                  )}
                </li>
              ))}
            </ul>
          )}

          {page.meta.incomplete ? (
            <p className="text-xs text-amber-300">
              This account has more repositories than can be searched at once. If yours is missing,
              type more of its name.
            </p>
          ) : null}

          {page.meta.page > 1 || page.meta.hasNextPage ? (
            <div className="flex items-center justify-between">
              <button
                type="button"
                disabled={page.meta.page <= 1 || repositories.isFetching}
                onClick={() => {
                  setSearch((current) => ({ ...current, page: current.page - 1 }));
                }}
                className={BUTTON_CLASS}
              >
                Previous
              </button>
              <span className="text-xs text-slate-400">
                Page {page.meta.page} · {page.meta.totalCount} repositories
              </span>
              <button
                type="button"
                disabled={!page.meta.hasNextPage || repositories.isFetching}
                onClick={() => {
                  setSearch((current) => ({ ...current, page: current.page + 1 }));
                }}
                className={BUTTON_CLASS}
              >
                Next
              </button>
            </div>
          ) : null}
        </>
      ) : null}

      <p className="text-xs text-slate-400">
        Not listed?{' '}
        {installation.settingsUrl ? (
          <>
            <a
              href={installation.settingsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={LINK_CLASS}
            >
              Change which repositories the app can read
            </a>{' '}
            or{' '}
          </>
        ) : null}
        <a href={installUrl} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
          install the app on another account
        </a>
        , then{' '}
        <button
          type="button"
          onClick={() => {
            void installations.refetch();
            void repositories.refetch();
          }}
          className={LINK_CLASS}
        >
          refresh this list
        </button>
        .
      </p>
    </div>
  );
}
