import type { Repository } from '@codeatlas/shared';
import { useCallback, useState } from 'react';
import { ErrorMessage } from '../components/ErrorMessage';
import { AcknowledgeDialog } from '../features/repositories/AcknowledgeDialog';
import { ConnectRepositoryDialog } from '../features/repositories/ConnectRepositoryDialog';
import { DisconnectRepositoryDialog } from '../features/repositories/DisconnectRepositoryDialog';
import { useRepositories } from '../features/repositories/queries';
import { RepositoryCard } from '../features/repositories/RepositoryCard';

type OpenDialog =
  | { kind: 'connect' }
  | { kind: 'disconnect'; repository: Repository }
  | { kind: 'acknowledge'; repository: Repository }
  | null;

/** The signed-in user's connected repositories, with the ways to add and remove them. */
export function RepositoriesPage() {
  const repositories = useRepositories();
  const [dialog, setDialog] = useState<OpenDialog>(null);
  const closeDialog = useCallback(() => {
    setDialog(null);
  }, []);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Repositories</h1>
          <p className="mt-1 text-sm text-slate-400">
            Repositories you have connected to CodeAtlas. Access is read-only.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            setDialog({ kind: 'connect' });
          }}
          className="rounded-md bg-slate-100 px-4 py-2 text-sm font-medium text-slate-900 hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
        >
          Connect repository
        </button>
      </div>

      <div className="mt-6">
        {repositories.isPending ? (
          <p role="status" className="text-sm text-slate-400">
            Loading repositories…
          </p>
        ) : null}

        {repositories.isError ? (
          <ErrorMessage
            title="Could not load your repositories"
            error={repositories.error}
            onRetry={() => void repositories.refetch()}
          />
        ) : null}

        {repositories.data?.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-700 px-6 py-10 text-center">
            <p className="text-slate-200">No repositories connected yet.</p>
            <p className="mt-1 text-sm text-slate-400">
              Connect one from your GitHub account, or any public repository by its address.
            </p>
          </div>
        ) : null}

        {repositories.data && repositories.data.length > 0 ? (
          <ul aria-label="Connected repositories" className="space-y-3">
            {repositories.data.map((repository) => (
              <RepositoryCard
                key={repository.id}
                repository={repository}
                onDisconnect={(target) => {
                  setDialog({ kind: 'disconnect', repository: target });
                }}
                onAcknowledge={(target) => {
                  setDialog({ kind: 'acknowledge', repository: target });
                }}
              />
            ))}
          </ul>
        ) : null}
      </div>

      {dialog?.kind === 'connect' ? <ConnectRepositoryDialog onClose={closeDialog} /> : null}
      {dialog?.kind === 'disconnect' ? (
        <DisconnectRepositoryDialog repository={dialog.repository} onClose={closeDialog} />
      ) : null}
      {dialog?.kind === 'acknowledge' ? (
        <AcknowledgeDialog repository={dialog.repository} onClose={closeDialog} />
      ) : null}
    </>
  );
}
