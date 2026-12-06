import type { Repository, RepositoryStatus } from '@codeatlas/shared';

const STATUS_LABELS: Record<RepositoryStatus, string> = {
  pending: 'Not indexed yet',
  indexing: 'Indexing…',
  ready: 'Ready',
  failed: 'Indexing failed',
  access_revoked: 'Access removed on GitHub',
  deleting: 'Being removed',
};

const STATUS_CLASSES: Record<RepositoryStatus, string> = {
  pending: 'border-slate-600 text-slate-300',
  indexing: 'border-sky-700 text-sky-300',
  ready: 'border-emerald-700 text-emerald-300',
  failed: 'border-red-700 text-red-300',
  access_revoked: 'border-amber-700 text-amber-300',
  deleting: 'border-slate-600 text-slate-400',
};

const BADGE_CLASS = 'rounded-full border px-2 py-0.5 text-xs';
const BUTTON_CLASS =
  'rounded-md border border-slate-600 px-3 py-1 text-sm text-slate-100 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400';

interface RepositoryCardProps {
  repository: Repository;
  onDisconnect: (repository: Repository) => void;
  onAcknowledge: (repository: Repository) => void;
}

/** One connected repository: what it is, its state, and the actions available on it. */
export function RepositoryCard({ repository, onDisconnect, onAcknowledge }: RepositoryCardProps) {
  const needsAcknowledgement =
    repository.isPrivate &&
    !repository.aiProcessingAcknowledged &&
    repository.status !== 'access_revoked';

  return (
    <li className="rounded-lg border border-slate-800 bg-slate-900/50 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex flex-wrap items-center gap-2 text-base font-medium">
            {repository.htmlUrl ? (
              <a
                href={repository.htmlUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-slate-100 underline-offset-4 hover:underline"
              >
                {repository.fullName}
              </a>
            ) : (
              <span>{repository.fullName}</span>
            )}
            <span className={`${BADGE_CLASS} border-slate-600 font-normal text-slate-300`}>
              {repository.isPrivate ? 'Private' : 'Public'}
            </span>
            <span className={`${BADGE_CLASS} font-normal ${STATUS_CLASSES[repository.status]}`}>
              {STATUS_LABELS[repository.status]}
            </span>
          </h2>
          {repository.description ? (
            <p className="mt-1 text-sm text-slate-400">{repository.description}</p>
          ) : null}
          <p className="mt-2 text-xs text-slate-500">
            Branch <span className="font-mono text-slate-300">{repository.trackedBranch}</span>
            {repository.primaryLanguage ? ` · ${repository.primaryLanguage}` : ''}
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            onDisconnect(repository);
          }}
          aria-label={`Disconnect ${repository.fullName}`}
          className={BUTTON_CLASS}
        >
          Disconnect
        </button>
      </div>

      {needsAcknowledgement ? (
        <div className="mt-3 flex flex-wrap items-center gap-3 rounded-md border border-amber-800 bg-amber-950/40 px-3 py-2 text-sm text-amber-100">
          <p>
            AI features are off for this private repository until you agree to how its code is
            processed.
          </p>
          <button
            type="button"
            onClick={() => {
              onAcknowledge(repository);
            }}
            aria-label={`Review AI processing for ${repository.fullName}`}
            className={BUTTON_CLASS}
          >
            Review
          </button>
        </div>
      ) : null}

      {repository.status === 'access_revoked' ? (
        <p className="mt-3 text-sm text-amber-300">
          GitHub no longer lets CodeAtlas read this repository. You can disconnect it, or restore
          access on GitHub.
        </p>
      ) : null}
    </li>
  );
}
