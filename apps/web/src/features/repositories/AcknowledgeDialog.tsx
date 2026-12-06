import type { Repository } from '@codeatlas/shared';
import { useState } from 'react';
import { ErrorMessage } from '../../components/ErrorMessage';
import { Modal } from '../../components/Modal';
import { AiProcessingNotice } from './AiProcessingNotice';
import { useUpdateRepository } from './queries';

interface AcknowledgeDialogProps {
  repository: Repository;
  /** Called when the dialog is dismissed and after the agreement was saved. */
  onClose: () => void;
}

/** Lets the user agree to AI processing for a private repository connected without it. */
export function AcknowledgeDialog({ repository, onClose }: AcknowledgeDialogProps) {
  const update = useUpdateRepository();
  const [checked, setChecked] = useState(false);

  return (
    <Modal title={`AI processing for ${repository.fullName}`} onClose={onClose}>
      <div className="space-y-4 text-sm">
        <AiProcessingNotice checked={checked} onChange={setChecked} />
        {update.isError ? (
          <ErrorMessage title="Could not save your choice" error={update.error} />
        ) : null}
        <div className="flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={update.isPending}
            className="rounded-md border border-slate-600 px-4 py-2 text-slate-100 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 disabled:opacity-50"
          >
            Not now
          </button>
          <button
            type="button"
            disabled={!checked || update.isPending}
            onClick={() => {
              update.mutate(
                { repositoryId: repository.id, body: { aiProcessingAcknowledged: true } },
                { onSuccess: onClose },
              );
            }}
            className="rounded-md bg-slate-100 px-4 py-2 font-medium text-slate-900 hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 disabled:opacity-50"
          >
            {update.isPending ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
