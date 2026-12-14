import { DEPENDENTS_LIMIT, type FileDetail, type FileRef } from '@codeatlas/shared';
import { Link } from 'react-router';
import { ErrorMessage } from '../../components/ErrorMessage';
import { useFileDependencies, useFileDependents } from './queries';

const HEADING_CLASS = 'mb-2 text-sm font-medium text-slate-300';
const NOTE_CLASS = 'text-sm text-slate-500';
const SUBHEADING_CLASS = 'mt-3 mb-1 text-xs text-slate-500';

interface FileLinksProps {
  repositoryId: string;
  file: FileDetail;
  /** Called with the ID of a file the user wants to see. */
  onOpen: (fileId: string) => void;
}

interface FileButtonProps {
  file: FileRef;
  /** What is shown under the path, e.g. the names an import takes. */
  detail?: string;
  onOpen: (fileId: string) => void;
}

function FileButton({ file, detail, onOpen }: FileButtonProps) {
  return (
    <button
      type="button"
      onClick={() => {
        onOpen(file.id);
      }}
      className="block w-full rounded px-1.5 py-0.5 text-left hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-sky-400"
    >
      <span className="block font-mono text-xs break-all text-sky-300">{file.path}</span>
      {detail !== undefined && detail !== '' ? (
        <span className="block text-xs break-words text-slate-500">{detail}</span>
      ) : null}
    </button>
  );
}

/** What a parsed file imports: files of the repository, packages, and imports that lead nowhere. */
function Imports({ repositoryId, file, onOpen }: FileLinksProps) {
  const dependencies = useFileDependencies(repositoryId, file.id);

  if (dependencies.isPending) {
    return (
      <p role="status" className={NOTE_CLASS}>
        Loading imports…
      </p>
    );
  }
  if (dependencies.isError) {
    return (
      <ErrorMessage
        title="Could not load the imports"
        error={dependencies.error}
        onRetry={() => void dependencies.refetch()}
      />
    );
  }

  const { files, packages, unresolved } = dependencies.data;
  if (files.length === 0 && packages.length === 0 && unresolved.length === 0) {
    return <p className={NOTE_CLASS}>This file imports nothing.</p>;
  }
  return (
    <>
      {files.length > 0 ? (
        <ul aria-label="Imported files">
          {files.map((entry) => (
            <li key={entry.file.id}>
              <FileButton
                file={entry.file}
                detail={entry.importedNames.join(', ')}
                onOpen={onOpen}
              />
            </li>
          ))}
        </ul>
      ) : null}
      {packages.length > 0 ? (
        <>
          <h3 id="packages-heading" className={SUBHEADING_CLASS}>
            Packages
          </h3>
          <ul aria-labelledby="packages-heading" className="flex flex-wrap gap-1 px-1.5">
            {packages.map((entry) => (
              <li
                key={entry.name}
                title={entry.importedNames.join(', ') || undefined}
                className="rounded border border-slate-700 px-1.5 py-0.5 font-mono text-xs break-all text-slate-300"
              >
                {entry.name}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {unresolved.length > 0 ? (
        <>
          <h3 id="unresolved-heading" className={SUBHEADING_CLASS}>
            Not found in this repository
          </h3>
          <ul aria-labelledby="unresolved-heading" className="px-1.5">
            {unresolved.map((entry) => (
              <li key={entry.specifier} className="font-mono text-xs break-all text-amber-200">
                {entry.specifier}
                <span className="font-sans text-slate-500"> · line {entry.line}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </>
  );
}

/** The files that import a file directly. */
function ImportedBy({ repositoryId, file, onOpen }: FileLinksProps) {
  const dependents = useFileDependents(repositoryId, file.id);

  if (dependents.isPending) {
    return (
      <p role="status" className={NOTE_CLASS}>
        Loading importers…
      </p>
    );
  }
  if (dependents.isError) {
    return (
      <ErrorMessage
        title="Could not load what imports this file"
        error={dependents.error}
        onRetry={() => void dependents.refetch()}
      />
    );
  }

  const { files, truncated } = dependents.data;
  if (files.length === 0) {
    return <p className={NOTE_CLASS}>No file in this repository imports it.</p>;
  }
  return (
    <>
      <ul aria-label="Files that import this file">
        {files.map((entry) => (
          <li key={entry.file.id}>
            <FileButton file={entry.file} onOpen={onOpen} />
          </li>
        ))}
      </ul>
      {truncated ? (
        <p className="mt-1 px-1.5 text-xs text-slate-500">
          Only the first {DEPENDENTS_LIMIT.toLocaleString()} are shown.
        </p>
      ) : null}
    </>
  );
}

/**
 * The selected file's place in the dependency graph: what it imports and what imports it.
 * Only parsed files have imports; any file can be imported.
 */
export function FileLinks(props: FileLinksProps) {
  return (
    <div className="space-y-5">
      {props.file.parseStatus === 'parsed' ? (
        <section aria-labelledby="imports-heading">
          <h2 id="imports-heading" className={HEADING_CLASS}>
            Imports
          </h2>
          <Imports {...props} />
        </section>
      ) : null}
      <section aria-labelledby="imported-by-heading">
        <h2 id="imported-by-heading" className={HEADING_CLASS}>
          Imported by
        </h2>
        <ImportedBy {...props} />
        <Link
          to={`/repos/${props.repositoryId}/impact?path=${encodeURIComponent(props.file.path)}`}
          className="mt-2 inline-block px-1.5 text-xs text-sky-400 underline-offset-4 hover:text-sky-300 hover:underline focus-visible:outline-2 focus-visible:outline-sky-400"
        >
          Everything that may be affected by a change to this file
        </Link>
      </section>
    </div>
  );
}
