import type { Repository } from '@codeatlas/shared';
import { ErrorMessage } from '../../components/ErrorMessage';
import { Modal } from '../../components/Modal';
import { useDisconnectRepository } from './queries';

interface DisconnectRepositoryDialogProps {
  repository: Repository;
  /** Called when the dialog is dismissed and after the repository was disconnected. */
  onClose: () => void;
}

/** Asks for confirmation before disconnecting, because it deletes what was stored. */
export function DisconnectRepositoryDialog({
  repository,
  onClose,
}: DisconnectRepositoryDialogProps) {
  const disconnect = useDisconnectRepository();

  return (
    <Modal title={`Disconnect ${repository.fullName}?`} onClose={onClose}>
      <div className="space-y-4 text-sm text-slate-300">
        <p>
          This removes the repository from CodeAtlas and deletes everything CodeAtlas has stored
          about it. The repository on GitHub is not changed, and you can connect it again later.
        </p>
        {disconnect.isError ? (
          <ErrorMessage title="Could not disconnect the repository" error={disconnect.error} />
        ) : null}
        <div className="flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={disconnect.isPending}
            className="rounded-md border border-slate-600 px-4 py-2 text-slate-100 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={disconnect.isPending}
            onClick={() => {
              disconnect.mutate(repository.id, { onSuccess: onClose });
            }}
            className="rounded-md bg-red-700 px-4 py-2 font-medium text-white hover:bg-red-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-400 disabled:opacity-50"
          >
            {disconnect.isPending ? 'Disconnecting…' : 'Disconnect'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
