import { IMPACT_MAX_PATHS, type FileEntry } from '@codeatlas/shared';
import { useState } from 'react';
import { FileTree } from '../files/FileTree';

interface FilePickerProps {
  repositoryId: string;
  /** The paths chosen so far, in the order they were chosen. */
  paths: readonly string[];
  onAdd: (path: string) => void;
  onRemove: (path: string) => void;
}

/**
 * Chooses the files whose change is to be followed: the chosen ones as a list, and the
 * repository's file tree to add more from.
 */
export function FilePicker({ repositoryId, paths, onAdd, onRemove }: FilePickerProps) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [last, setLast] = useState<string | null>(null);
  const full = paths.length >= IMPACT_MAX_PATHS;

  function toggle(path: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(path)) {
        next.add(path);
      }
      return next;
    });
  }

  function choose(file: FileEntry) {
    if (paths.includes(file.path)) {
      setLast(`${file.path} is already chosen.`);
      return;
    }
    if (full) {
      return;
    }
    setLast(`Added ${file.path}.`);
    onAdd(file.path);
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]">
      <section
        aria-labelledby="picker-tree-heading"
        className="rounded-lg border border-slate-800 bg-slate-900/50 p-3"
      >
        <h2 id="picker-tree-heading" className="mb-2 text-sm font-medium text-slate-300">
          Add a file
        </h2>
        <div className="max-h-72 overflow-y-auto">
          <FileTree
            repositoryId={repositoryId}
            expanded={expanded}
            onToggle={toggle}
            selectedFileId={null}
            onSelect={choose}
          />
        </div>
        <p role="status" className="mt-2 min-h-4 text-xs text-slate-500">
          {full ? `${IMPACT_MAX_PATHS} files are the most one analysis takes.` : (last ?? '')}
        </p>
      </section>

      <section aria-labelledby="picker-chosen-heading">
        <h2 id="picker-chosen-heading" className="mb-2 text-sm font-medium text-slate-300">
          Changed files
        </h2>
        {paths.length === 0 ? (
          <p className="text-sm text-slate-400">
            Choose one or more files from the tree to see what may be affected when they change.
          </p>
        ) : (
          <ul aria-labelledby="picker-chosen-heading" className="space-y-1">
            {paths.map((path) => (
              <li key={path} className="flex items-center gap-2">
                <span className="min-w-0 font-mono text-sm break-all text-slate-100">{path}</span>
                <button
                  type="button"
                  aria-label={`Remove ${path}`}
                  onClick={() => {
                    onRemove(path);
                  }}
                  className="shrink-0 rounded px-1.5 text-sm text-slate-400 hover:bg-slate-800 hover:text-slate-100 focus-visible:outline-2 focus-visible:outline-sky-400"
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
