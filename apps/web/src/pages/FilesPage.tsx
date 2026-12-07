import { hasIndexedContent, type FileDetail } from '@codeatlas/shared';
import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { ErrorMessage } from '../components/ErrorMessage';
import { CodeView } from '../features/files/CodeView';
import { FileLinks } from '../features/files/FileLinks';
import { FileTree } from '../features/files/FileTree';
import {
  ancestorDirectories,
  lineCountText,
  parseLineRange,
  parseStatusText,
  type LineRange,
} from '../features/files/labels';
import { useFile, useFileContent } from '../features/files/queries';
import { SymbolOutline } from '../features/files/SymbolOutline';
import { SymbolSearch } from '../features/files/SymbolSearch';
import { useRepository } from '../features/indexing/queries';
import { ApiClientError } from '../lib/api/client';

const LINK_CLASS =
  'text-sm text-sky-400 underline-offset-4 hover:text-sky-300 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400';

function isMissing(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    (error.code === 'NOT_FOUND' || error.code === 'VALIDATION_ERROR')
  );
}

interface FilePanelProps {
  repositoryId: string;
  file: FileDetail;
  /** The symbol to set apart in the code, if it is one of this file's. */
  selectedSymbolId: string | null;
  /** Lines to set apart when no symbol is selected. */
  selectedLines: LineRange | null;
}

/** The selected file: what it is, how it was indexed, and its text. */
function FilePanel({ repositoryId, file, selectedSymbolId, selectedLines }: FilePanelProps) {
  const [showChunks, setShowChunks] = useState(false);
  const indexed = hasIndexedContent(file.parseStatus);
  const content = useFileContent(repositoryId, file.id, indexed);
  const symbol = file.symbols.find((item) => item.id === selectedSymbolId);

  return (
    <section aria-labelledby="file-heading" className="min-w-0">
      <h2 id="file-heading" className="font-mono text-sm break-all text-slate-100">
        {file.path}
      </h2>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="text-xs text-slate-400">
          {file.language !== null ? `${file.language} · ` : ''}
          {lineCountText(file.lineCount)} · {parseStatusText(file.parseStatus, file.skipReason)}
          {indexed
            ? ` · ${file.chunks.length.toLocaleString()} ${file.chunks.length === 1 ? 'chunk' : 'chunks'}`
            : ''}
        </p>
        {indexed && file.chunks.length > 0 ? (
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={showChunks}
              onChange={(event) => {
                setShowChunks(event.target.checked);
              }}
              className="accent-sky-500"
            />
            Show chunk boundaries
          </label>
        ) : null}
      </div>

      <div className="mt-3">
        {!indexed ? (
          <p className="rounded-lg border border-slate-800 bg-slate-900/50 px-4 py-3 text-sm text-slate-300">
            {file.parseStatus === 'skipped'
              ? 'This file is listed but was left out of the index, so its content is not stored.'
              : 'The content of this file has not been indexed.'}
          </p>
        ) : null}
        {indexed && content.isPending ? (
          <p role="status" className="text-sm text-slate-400">
            Loading content…
          </p>
        ) : null}
        {indexed && content.isError ? (
          <ErrorMessage
            title="Could not load the content"
            error={content.error}
            onRetry={() => void content.refetch()}
          />
        ) : null}
        {indexed && content.data !== undefined ? (
          <CodeView
            content={content.data.content}
            chunks={file.chunks}
            showChunks={showChunks}
            highlight={
              symbol === undefined
                ? selectedLines
                : { startLine: symbol.startLine, endLine: symbol.endLine }
            }
          />
        ) : null}
      </div>
    </section>
  );
}

/** The file explorer of one repository: its tree, a file's text, and that file's symbols. */
export function FilesPage() {
  const { repositoryId = '' } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const fileId = searchParams.get('file');
  const symbolId = searchParams.get('symbol');
  const lines = parseLineRange(searchParams.get('lines'));

  const repository = useRepository(repositoryId);
  const readable = repository.data !== undefined && repository.data.status !== 'access_revoked';
  const file = useFile(repositoryId, readable ? fileId : null);

  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set<string>());
  // A file reached by search or by a link may sit in folders that are still closed: open
  // them once, when the file becomes known. Afterwards the user may close them again.
  const [revealedPath, setRevealedPath] = useState<string | null>(null);
  const selectedPath = file.data?.path ?? null;
  if (selectedPath !== null && selectedPath !== revealedPath) {
    setRevealedPath(selectedPath);
    setExpanded((current) => new Set([...current, ...ancestorDirectories(selectedPath)]));
  }

  function select(nextFileId: string, nextSymbolId?: string) {
    const next = new URLSearchParams({ file: nextFileId });
    if (nextSymbolId !== undefined) {
      next.set('symbol', nextSymbolId);
    }
    setSearchParams(next);
  }

  function toggle(path: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(path)) {
        next.add(path);
      }
      return next;
    });
  }

  const backLink = (
    <Link to={`/repos/${repositoryId}`} className={LINK_CLASS}>
      ← {repository.data?.fullName ?? 'Repository'}
    </Link>
  );

  if (repository.isPending) {
    return (
      <p role="status" className="text-sm text-slate-400">
        Loading repository…
      </p>
    );
  }

  if (repository.isError) {
    return (
      <div className="space-y-4">
        <Link to="/repos" className={LINK_CLASS}>
          ← All repositories
        </Link>
        {isMissing(repository.error) ? (
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">Repository not found</h1>
            <p className="mt-1 text-sm text-slate-400">
              It may have been disconnected, or it is not one of yours.
            </p>
          </div>
        ) : (
          <ErrorMessage
            title="Could not load this repository"
            error={repository.error}
            onRetry={() => void repository.refetch()}
          />
        )}
      </div>
    );
  }

  if (!readable) {
    return (
      <div className="space-y-4">
        {backLink}
        <h1 className="text-2xl font-semibold tracking-tight">Files</h1>
        <p className="max-w-xl rounded-md border border-amber-800 bg-amber-950/40 px-3 py-2 text-sm text-amber-100">
          GitHub no longer lets CodeAtlas read this repository, so its files cannot be shown.
        </p>
      </div>
    );
  }

  const { fileCount, symbolCount, chunkCount } = repository.data;

  return (
    <div className="space-y-6">
      <div>
        {backLink}
        <h1 className="mt-3 text-2xl font-semibold tracking-tight">Files</h1>
        <p className="mt-1 text-sm text-slate-400">
          {fileCount.toLocaleString()} files · {symbolCount.toLocaleString()} symbols ·{' '}
          {chunkCount.toLocaleString()} chunks
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-[18rem_minmax(0,1fr)] xl:grid-cols-[18rem_minmax(0,1fr)_16rem]">
        <div className="space-y-4">
          <SymbolSearch
            repositoryId={repositoryId}
            onSelect={(match) => {
              select(match.file.id, match.id);
            }}
          />
          <div className="max-h-[70vh] overflow-auto rounded-lg border border-slate-800 p-2">
            <FileTree
              repositoryId={repositoryId}
              expanded={expanded}
              onToggle={toggle}
              selectedFileId={fileId}
              onSelect={(entry) => {
                select(entry.id);
              }}
            />
          </div>
        </div>

        <div className="min-w-0">
          {fileId === null ? (
            <p className="text-sm text-slate-400">Select a file to see its content.</p>
          ) : null}
          {fileId !== null && file.isPending ? (
            <p role="status" className="text-sm text-slate-400">
              Loading file…
            </p>
          ) : null}
          {fileId !== null && file.isError ? (
            isMissing(file.error) ? (
              <p className="text-sm text-slate-400">
                This file is not in the index. It may have been removed since the last run.
              </p>
            ) : (
              <ErrorMessage
                title="Could not load this file"
                error={file.error}
                onRetry={() => void file.refetch()}
              />
            )
          ) : null}
          {file.data !== undefined ? (
            // Keyed by file, so the chunk toggle starts off again for each one.
            <FilePanel
              key={file.data.id}
              repositoryId={repositoryId}
              file={file.data}
              selectedSymbolId={symbolId}
              selectedLines={lines}
            />
          ) : null}
        </div>

        {file.data !== undefined ? (
          <aside aria-label="About this file" className="space-y-5 lg:col-start-2 xl:col-start-3">
            {hasIndexedContent(file.data.parseStatus) ? (
              <section aria-labelledby="outline-heading">
                <h2 id="outline-heading" className="mb-2 text-sm font-medium text-slate-300">
                  Outline
                </h2>
                <SymbolOutline
                  repositoryId={repositoryId}
                  symbols={file.data.symbols}
                  selectedSymbolId={symbolId}
                  onSelect={(symbol) => {
                    select(file.data.id, symbol.id);
                  }}
                  onOpen={select}
                />
              </section>
            ) : null}
            <FileLinks repositoryId={repositoryId} file={file.data} onOpen={select} />
          </aside>
        ) : null}
      </div>
    </div>
  );
}
