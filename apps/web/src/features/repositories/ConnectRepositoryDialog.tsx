import type { ConnectableRepository } from '@codeatlas/shared';
import { useState } from 'react';
import { ErrorMessage } from '../../components/ErrorMessage';
import { Modal } from '../../components/Modal';
import { AiProcessingNotice } from './AiProcessingNotice';
import { InstallationRepositoryPicker } from './InstallationRepositoryPicker';
import { PublicUrlForm } from './PublicUrlForm';
import { useConnectRepository } from './queries';

type Tab = 'installation' | 'url';

const TABS: { id: Tab; label: string }[] = [
  { id: 'installation', label: 'From the GitHub App' },
  { id: 'url', label: 'Public repository address' },
];

interface ConnectRepositoryDialogProps {
  /** Called when the dialog is dismissed and after a repository was connected. */
  onClose: () => void;
}

/**
 * The dialog for connecting a repository: pick one from a GitHub App installation, or name
 * a public one by its address. A private repository adds a step that explains how its code
 * is processed and asks for agreement.
 */
export function ConnectRepositoryDialog({ onClose }: ConnectRepositoryDialogProps) {
  const connect = useConnectRepository();
  const [tab, setTab] = useState<Tab>('installation');
  /** The private repository waiting for the acknowledgement step, if any. */
  const [pending, setPending] = useState<{
    repository: ConnectableRepository;
    installationId: string;
  } | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);

  function connectFromInstallation(
    repository: ConnectableRepository,
    installationId: string,
    aiProcessingAcknowledged?: boolean,
  ): void {
    connect.mutate(
      {
        installationId,
        githubRepoId: repository.githubRepoId,
        ...(aiProcessingAcknowledged === undefined ? {} : { aiProcessingAcknowledged }),
      },
      { onSuccess: onClose },
    );
  }

  function pick(repository: ConnectableRepository, installationId: string): void {
    connect.reset();
    if (repository.isPrivate) {
      setAcknowledged(false);
      setPending({ repository, installationId });
      return;
    }
    connectFromInstallation(repository, installationId);
  }

  const failure = connect.isError ? (
    <ErrorMessage title="Could not connect the repository" error={connect.error} />
  ) : null;

  if (pending !== null) {
    return (
      <Modal title={`Connect ${pending.repository.fullName}`} onClose={onClose}>
        <div className="space-y-4">
          <AiProcessingNotice checked={acknowledged} onChange={setAcknowledged} />
          {failure}
          <div className="flex justify-end gap-3 text-sm">
            <button
              type="button"
              disabled={connect.isPending}
              onClick={() => {
                connect.reset();
                setPending(null);
              }}
              className="rounded-md border border-slate-600 px-4 py-2 text-slate-100 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 disabled:opacity-50"
            >
              Back
            </button>
            <button
              type="button"
              disabled={connect.isPending}
              onClick={() => {
                connectFromInstallation(pending.repository, pending.installationId, acknowledged);
              }}
              className="rounded-md bg-slate-100 px-4 py-2 font-medium text-slate-900 hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 disabled:opacity-50"
            >
              {connect.isPending
                ? 'Connecting…'
                : acknowledged
                  ? 'Connect'
                  : 'Connect without AI features'}
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title="Connect a repository" onClose={onClose}>
      <div className="space-y-4">
        <div role="tablist" aria-label="How to choose the repository" className="flex gap-2">
          {TABS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => {
                connect.reset();
                setTab(id);
              }}
              className={`rounded-md px-3 py-1.5 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400 ${
                tab === id
                  ? 'bg-slate-100 font-medium text-slate-900'
                  : 'border border-slate-700 text-slate-300 hover:bg-slate-800'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div role="tabpanel">
          {tab === 'installation' ? (
            <InstallationRepositoryPicker onPick={pick} busy={connect.isPending} />
          ) : (
            <PublicUrlForm
              busy={connect.isPending}
              onSubmit={(url) => {
                connect.mutate({ url }, { onSuccess: onClose });
              }}
            />
          )}
        </div>

        {failure}
      </div>
    </Modal>
  );
}
