import {
  SEARCH_QUERY_MAX_LENGTH,
  searchModeSchema,
  symbolKindSchema,
  type SearchMode,
  type SymbolKind,
} from '@codeatlas/shared';
import { useId, useMemo, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { ErrorMessage } from '../components/ErrorMessage';
import { symbolKindLabel } from '../features/files/labels';
import { useRepository } from '../features/indexing/queries';
import {
  readSearchState,
  SEARCH_MODE_LABELS,
  semanticNotice,
  toSearchBody,
} from '../features/search/labels';
import { useCodeSearch } from '../features/search/queries';
import { SearchResultCard } from '../features/search/SearchResultCard';
import { UsageIndicator } from '../features/search/UsageIndicator';
import { ApiClientError } from '../lib/api/client';

const LINK_CLASS =
  'text-sm text-sky-400 underline-offset-4 hover:text-sky-300 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400';
const INPUT_CLASS =
  'w-full rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-sm text-slate-100 placeholder:text-slate-500 focus-visible:outline-2 focus-visible:outline-sky-400';
const LABEL_CLASS = 'mb-1 block text-xs font-medium text-slate-400';

function isMissing(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    (error.code === 'NOT_FOUND' || error.code === 'VALIDATION_ERROR')
  );
}

/**
 * Search in one repository: a question or a name goes in, the pieces of code that match
 * come out, each linking into the file explorer.
 */
export function SearchPage() {
  const { repositoryId = '' } = useParams();
  const repository = useRepository(repositoryId);
  const location = useLocation();
  const navigate = useNavigate();
  const ids = {
    query: useId(),
    mode: useId(),
    directory: useId(),
    languages: useId(),
    kind: useId(),
  };

  // What was last asked. It lives in the history entry, so it survives a visit to a result.
  const submitted = useMemo(() => readSearchState(location.state), [location.state]);
  const [query, setQuery] = useState(submitted?.query ?? '');
  const [mode, setMode] = useState<SearchMode>(submitted?.mode ?? 'hybrid');
  const [directory, setDirectory] = useState(submitted?.filters.pathPrefix ?? '');
  const [languages, setLanguages] = useState(submitted?.filters.languages.join(', ') ?? '');
  const [kind, setKind] = useState<SymbolKind | ''>(submitted?.filters.kinds[0] ?? '');
  const [invalid, setInvalid] = useState(false);

  const data = repository.data;
  const searchable =
    data !== undefined && data.status !== 'access_revoked' && data.indexedCommitSha !== null;
  const search = useCodeSearch(repositoryId, searchable ? submitted : null);

  function submit(event: FormEvent) {
    event.preventDefault();
    const body = toSearchBody({ query, mode, directory, languages, kind });
    if (body === null) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (JSON.stringify(body) === JSON.stringify(submitted)) {
      // The same search again: ask again, the index or the quota may have changed.
      void search.refetch();
      return;
    }
    void navigate('.', { replace: true, state: { search: body } });
  }

  if (repository.isPending) {
    return (
      <p role="status" className="text-sm text-slate-400">
        Loading repository…
      </p>
    );
  }

  if (repository.isError) {
    return (
      <div className="space-y-4">
        <Link to="/repos" className={LINK_CLASS}>
          ← All repositories
        </Link>
        {isMissing(repository.error) ? (
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">Repository not found</h1>
            <p className="mt-1 text-sm text-slate-400">
              It may have been disconnected, or it is not one of yours.
            </p>
          </div>
        ) : (
          <ErrorMessage
            title="Could not load this repository"
            error={repository.error}
            onRetry={() => void repository.refetch()}
          />
        )}
      </div>
    );
  }

  const heading = (
    <div>
      <Link to={`/repos/${repositoryId}`} className={LINK_CLASS}>
        ← {repository.data.fullName}
      </Link>
      <h1 className="mt-3 text-2xl font-semibold tracking-tight">Search</h1>
    </div>
  );

  if (!searchable) {
    return (
      <div className="space-y-4">
        {heading}
        <p className="max-w-xl rounded-md border border-amber-800 bg-amber-950/40 px-3 py-2 text-sm text-amber-100">
          {repository.data.status === 'access_revoked'
            ? 'GitHub no longer lets CodeAtlas read this repository, so it cannot be searched.'
            : 'This repository has not been indexed yet. Search works once its first index is done.'}
        </p>
      </div>
    );
  }

  const results = search.data;
  const notice = results === undefined ? null : semanticNotice(results.meta);

  return (
    <div className="space-y-6">
      {heading}

      <form
        role="search"
        aria-label="Code"
        onSubmit={submit}
        className="space-y-3 rounded-lg border border-slate-800 bg-slate-900/50 p-4"
      >
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-64 flex-1">
            <label htmlFor={ids.query} className={LABEL_CLASS}>
              What are you looking for?
            </label>
            <input
              id={ids.query}
              type="search"
              value={query}
              maxLength={SEARCH_QUERY_MAX_LENGTH}
              autoComplete="off"
              spellCheck={false}
              placeholder="A question, a few words, or a name such as refreshToken"
              onChange={(event) => {
                setQuery(event.target.value);
              }}
              className={INPUT_CLASS}
            />
          </div>
          <button
            type="submit"
            disabled={query.trim() === ''}
            className="rounded-md bg-slate-100 px-4 py-1.5 text-sm font-medium text-slate-900 hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Search
          </button>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label htmlFor={ids.mode} className={LABEL_CLASS}>
              Search by
            </label>
            <select
              id={ids.mode}
              value={mode}
              onChange={(event) => {
                setMode(searchModeSchema.parse(event.target.value));
              }}
              className={INPUT_CLASS}
            >
              {searchModeSchema.options.map((option) => (
                <option key={option} value={option}>
                  {SEARCH_MODE_LABELS[option]}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor={ids.directory} className={LABEL_CLASS}>
              In directory
            </label>
            <input
              id={ids.directory}
              type="text"
              value={directory}
              maxLength={1000}
              autoComplete="off"
              spellCheck={false}
              placeholder="src/auth"
              onChange={(event) => {
                setDirectory(event.target.value);
              }}
              className={INPUT_CLASS}
            />
          </div>
          <div>
            <label htmlFor={ids.languages} className={LABEL_CLASS}>
              Languages
            </label>
            <input
              id={ids.languages}
              type="text"
              value={languages}
              maxLength={200}
              autoComplete="off"
              spellCheck={false}
              placeholder="TypeScript, Python"
              onChange={(event) => {
                setLanguages(event.target.value);
              }}
              className={INPUT_CLASS}
            />
          </div>
          <div>
            <label htmlFor={ids.kind} className={LABEL_CLASS}>
              Kind of symbol
            </label>
            <select
              id={ids.kind}
              value={kind}
              onChange={(event) => {
                const value = symbolKindSchema.safeParse(event.target.value);
                setKind(value.success ? value.data : '');
              }}
              className={INPUT_CLASS}
            >
              <option value="">Any</option>
              {symbolKindSchema.options.map((option) => (
                <option key={option} value={option}>
                  {symbolKindLabel(option)}
                </option>
              ))}
            </select>
          </div>
        </div>

        {invalid ? (
          <p role="alert" className="text-sm text-red-300">
            Check the filters: the directory must be a path inside the repository, such as src/auth,
            and at most twenty languages can be named.
          </p>
        ) : null}
      </form>

      {submitted === null ? (
        <p className="text-sm text-slate-400">
          Ask in your own words (“where are sessions renewed?”) or type a name from the code.
          Results link into the file explorer.
        </p>
      ) : null}

      {submitted !== null && search.isPending ? (
        <p role="status" className="text-sm text-slate-400">
          Searching…
        </p>
      ) : null}

      {submitted !== null && search.isError ? (
        <ErrorMessage
          title="Could not search"
          error={search.error}
          onRetry={() => void search.refetch()}
        />
      ) : null}

      {results !== undefined && !search.isError ? (
        <section aria-labelledby="results-heading" className="space-y-3">
          <h2 id="results-heading" className="text-lg font-medium">
            {results.data.length === 0
              ? 'No results'
              : `${results.data.length.toLocaleString()} ${results.data.length === 1 ? 'result' : 'results'}`}
            {search.isPlaceholderData ? (
              <span role="status" className="ml-3 text-sm font-normal text-slate-400">
                Searching…
              </span>
            ) : null}
          </h2>
          {notice !== null ? (
            <p
              role="note"
              className="rounded-md border border-amber-800 bg-amber-950/40 px-3 py-2 text-sm text-amber-100"
            >
              {notice}
            </p>
          ) : null}
          {results.data.length === 0 ? (
            <p className="text-sm text-slate-400">
              Nothing in this repository matches. Try other words, or fewer filters.
            </p>
          ) : (
            <ol aria-label="Search results" className="space-y-3">
              {results.data.map((result) => (
                <li key={result.chunkId}>
                  <SearchResultCard repositoryId={repositoryId} result={result} />
                </li>
              ))}
            </ol>
          )}
        </section>
      ) : null}

      <UsageIndicator />
    </div>
  );
}
