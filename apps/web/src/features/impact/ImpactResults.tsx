import type { AffectedFile, Impact } from '@codeatlas/shared';
import { Link } from 'react-router';
import {
  chainPaths,
  distanceLabel,
  groupAffected,
  importText,
  moduleName,
  usesText,
} from './labels';

const FILE_LINK_CLASS =
  'font-mono text-sm break-all text-sky-300 underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400';

interface ImpactResultsProps {
  repositoryId: string;
  impact: Pick<Impact, 'affected' | 'distances'>;
  /** What an AI model said about single files, by file ID. */
  notes: ReadonlyMap<string, string>;
}

function fileAddress(repositoryId: string, fileId: string, line?: number): string {
  const base = `/repos/${repositoryId}/files?file=${encodeURIComponent(fileId)}`;
  return line === undefined ? base : `${base}&lines=${line}-${line}`;
}

interface AffectedRowProps {
  repositoryId: string;
  entry: AffectedFile;
  byId: ReadonlyMap<string, AffectedFile>;
  note: string | undefined;
}

function AffectedRow({ repositoryId, entry, byId, note }: AffectedRowProps) {
  const uses = usesText(entry);
  const chain = chainPaths(entry, byId);
  return (
    <li className="py-2">
      <Link to={fileAddress(repositoryId, entry.file.id)} className={FILE_LINK_CLASS}>
        {entry.file.path}
      </Link>
      {entry.distance > 1 ? (
        <p className="mt-0.5 font-mono text-xs break-all text-slate-400">
          <span className="sr-only">Reaches the change through: </span>
          {chain.join(' → ')}
        </p>
      ) : null}
      <p className="mt-0.5 text-xs text-slate-400">
        <Link
          to={fileAddress(repositoryId, entry.file.id, entry.via.line)}
          className="underline-offset-4 hover:text-slate-200 hover:underline focus-visible:outline-2 focus-visible:outline-sky-400"
        >
          Line {entry.via.line}
        </Link>
        {': '}
        <span className="break-all">{importText(entry.via)}</span>
        {entry.distance > 1 ? (
          <>
            {' '}
            (<span className="font-mono break-all">{entry.via.file.path}</span>)
          </>
        ) : null}
        {entry.otherRoutes > 0
          ? `; ${entry.otherRoutes} other ${entry.otherRoutes === 1 ? 'route is' : 'routes are'} as short`
          : ''}
      </p>
      {uses !== null ? <p className="mt-0.5 text-xs break-words text-slate-400">{uses}</p> : null}
      {note !== undefined ? (
        <p className="mt-1 border-l-2 border-slate-700 pl-2 text-xs text-slate-300">
          <span className="text-slate-500">AI note: </span>
          {note}
        </p>
      ) : null}
    </li>
  );
}

/**
 * The affected files, nearest first: a section for each distance, and within it the files
 * of each directory, each with the import that brings it in.
 */
export function ImpactResults({ repositoryId, impact, notes }: ImpactResultsProps) {
  const byId = new Map(impact.affected.map((entry) => [entry.file.id, entry]));
  const totals = new Map(impact.distances.map((entry) => [entry.distance, entry.files]));

  return (
    <div className="space-y-6">
      {groupAffected(impact.affected).map((group) => {
        const total = totals.get(group.distance) ?? group.files;
        const headingId = `impact-distance-${group.distance}`;
        return (
          <section key={group.distance} aria-labelledby={headingId}>
            <h2 id={headingId} className="text-base font-medium text-slate-100">
              {distanceLabel(group.distance)}{' '}
              <span className="text-sm font-normal text-slate-400">
                {total > group.files
                  ? `(${group.files.toLocaleString()} of ${total.toLocaleString()} shown)`
                  : `(${total.toLocaleString()})`}
              </span>
            </h2>
            <div className="mt-2 space-y-3">
              {group.modules.map((module) => (
                <div
                  key={module.path}
                  className="rounded-lg border border-slate-800 bg-slate-900/50 px-3 py-2"
                >
                  <h3 className="font-mono text-xs text-slate-400">
                    {moduleName(module.path)}{' '}
                    <span className="font-sans">· {module.files.length.toLocaleString()}</span>
                  </h3>
                  <ul
                    aria-label={`${distanceLabel(group.distance)}, in ${moduleName(module.path)}`}
                    className="divide-y divide-slate-800"
                  >
                    {module.files.map((entry) => (
                      <AffectedRow
                        key={entry.file.id}
                        repositoryId={repositoryId}
                        entry={entry}
                        byId={byId}
                        note={notes.get(entry.file.id)}
                      />
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}
