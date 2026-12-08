import type { IndexRun } from '@codeatlas/shared';
import {
  durationText,
  formatDateTime,
  RUN_STATUS_CLASSES,
  RUN_STATUS_LABELS,
  runTypeLabel,
  triggerLabel,
} from './labels';

interface RunHistoryProps {
  runs: readonly IndexRun[];
}

/** The repository's recent index runs, newest first. */
export function RunHistory({ runs }: RunHistoryProps) {
  if (runs.length === 0) {
    return <p className="text-sm text-slate-400">No runs yet.</p>;
  }

  return (
    <div className="overflow-x-auto rounded-lg border border-slate-800">
      <table className="w-full text-left text-sm">
        <caption className="sr-only">Recent index runs</caption>
        <thead className="border-b border-slate-800 text-xs text-slate-400">
          <tr>
            <th scope="col" className="px-4 py-2 font-medium">
              Started
            </th>
            <th scope="col" className="px-4 py-2 font-medium">
              Reason
            </th>
            <th scope="col" className="px-4 py-2 font-medium">
              Result
            </th>
            <th scope="col" className="px-4 py-2 text-right font-medium">
              Files
            </th>
            <th scope="col" className="px-4 py-2 text-right font-medium">
              Changed
            </th>
            <th scope="col" className="px-4 py-2 text-right font-medium">
              Duration
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-800">
          {runs.map((run) => (
            <tr key={run.id}>
              <td className="px-4 py-2 whitespace-nowrap text-slate-200">
                <time dateTime={run.startedAt ?? run.createdAt}>
                  {formatDateTime(run.startedAt ?? run.createdAt)}
                </time>
              </td>
              <td className="px-4 py-2 text-slate-300">
                {triggerLabel(run.trigger)}
                <span className="block text-xs text-slate-500">{runTypeLabel(run.type)}</span>
              </td>
              <td className="px-4 py-2">
                <span
                  className={`rounded-full border px-2 py-0.5 text-xs ${RUN_STATUS_CLASSES[run.status]}`}
                >
                  {RUN_STATUS_LABELS[run.status]}
                </span>
                {run.status === 'failed' && run.errorMessage !== null ? (
                  <span className="mt-1 block text-xs text-red-300">{run.errorMessage}</span>
                ) : null}
              </td>
              <td className="px-4 py-2 text-right text-slate-300">
                {run.status === 'completed' ? run.filesTotal.toLocaleString() : '–'}
              </td>
              <td className="px-4 py-2 text-right text-slate-300">
                {run.status === 'completed' ? run.filesChanged.toLocaleString() : '–'}
              </td>
              <td className="px-4 py-2 text-right whitespace-nowrap text-slate-300">
                {run.finishedAt !== null ? (durationText(run) ?? '–') : '–'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
