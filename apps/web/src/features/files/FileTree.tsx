import { hasIndexedContent, type FileEntry } from '@codeatlas/shared';
import { ErrorMessage } from '../../components/ErrorMessage';
import { parseStatusText } from './labels';
import { useFileTree } from './queries';

const ROW_CLASS =
  'flex w-full items-center gap-1.5 rounded px-1.5 py-0.5 text-left text-sm hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-sky-400';

interface FileTreeProps {
  repositoryId: string;
  /** Paths of the directories that are open. */
  expanded: ReadonlySet<string>;
  onToggle: (path: string) => void;
  selectedFileId: string | null;
  onSelect: (file: FileEntry) => void;
}

interface LevelProps extends FileTreeProps {
  path: string;
}

/** The entries of one directory. Each open directory inside it loads its own level. */
function Level({ path, ...tree }: LevelProps) {
  const { repositoryId, expanded, onToggle, selectedFileId, onSelect } = tree;
  const level = useFileTree(repositoryId, path);

  if (level.isPending) {
    return (
      <li role="status" className="px-1.5 py-0.5 text-sm text-slate-500">
        Loading…
      </li>
    );
  }
  if (level.isError) {
    return (
      <li className="py-1">
        <ErrorMessage
          title="Could not load this folder"
          error={level.error}
          onRetry={() => void level.refetch()}
        />
      </li>
    );
  }
  if (level.data.entries.length === 0) {
    return (
      <li className="px-1.5 py-0.5 text-sm text-slate-500">
        {path === '' ? 'No files yet. Index the repository to see them here.' : 'Empty'}
      </li>
    );
  }

  return (
    <>
      {level.data.entries.map((entry) => {
        if (entry.type === 'directory') {
          const open = expanded.has(entry.path);
          return (
            <li key={entry.path}>
              <button
                type="button"
                aria-expanded={open}
                onClick={() => {
                  onToggle(entry.path);
                }}
                className={`${ROW_CLASS} text-slate-200`}
              >
                <span aria-hidden="true" className="w-3 text-slate-500">
                  {open ? '▾' : '▸'}
                </span>
                <span className="truncate">{entry.name}</span>
                <span className="ml-auto text-xs text-slate-500">
                  {entry.fileCount.toLocaleString()}
                </span>
              </button>
              {open ? (
                <ul aria-label={entry.path} className="ml-3 border-l border-slate-800 pl-1.5">
                  <Level {...tree} path={entry.path} />
                </ul>
              ) : null}
            </li>
          );
        }

        const indexed = hasIndexedContent(entry.parseStatus);
        const selected = entry.id === selectedFileId;
        return (
          <li key={entry.path}>
            <button
              type="button"
              aria-current={selected ? 'true' : undefined}
              title={indexed ? undefined : parseStatusText(entry.parseStatus, entry.skipReason)}
              onClick={() => {
                onSelect(entry);
              }}
              className={`${ROW_CLASS} ${selected ? 'bg-slate-800 text-white' : indexed ? 'text-slate-300' : 'text-slate-500'}`}
            >
              <span aria-hidden="true" className="w-3" />
              <span className="truncate">{entry.name}</span>
              {indexed ? null : <span className="sr-only"> (not indexed)</span>}
            </button>
          </li>
        );
      })}
    </>
  );
}

/** The repository's files as a tree that loads one folder at a time. */
export function FileTree(props: FileTreeProps) {
  return (
    <nav aria-label="Files">
      <ul>
        <Level {...props} path="" />
      </ul>
    </nav>
  );
}
