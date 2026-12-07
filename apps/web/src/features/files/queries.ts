import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import {
  fetchFile,
  fetchFileContent,
  fetchFileDependencies,
  fetchFileDependents,
  fetchFileTree,
  fetchSymbol,
  fileContentQueryKey,
  fileDependenciesQueryKey,
  fileDependentsQueryKey,
  fileQueryKey,
  fileTreeQueryKey,
  searchSymbols,
  symbolQueryKey,
  symbolSearchQueryKey,
} from '../../lib/api/code';

/** A search starts once this many characters were typed. */
export const SYMBOL_SEARCH_MIN_LENGTH = 2;

/** How long typing has to pause before a search is sent. */
export const SYMBOL_SEARCH_DELAY_MS = 250;

/** One level of the file tree. Loaded when the directory is first opened. */
export function useFileTree(repositoryId: string, path: string, enabled = true) {
  return useQuery({
    queryKey: fileTreeQueryKey(repositoryId, path),
    queryFn: ({ signal }) => fetchFileTree(repositoryId, path, signal),
    enabled,
  });
}

/** The selected file with its outline and chunk ranges. */
export function useFile(repositoryId: string, fileId: string | null) {
  return useQuery({
    queryKey: fileQueryKey(repositoryId, fileId ?? 'none'),
    queryFn: ({ signal }) => fetchFile(repositoryId, fileId ?? '', signal),
    enabled: fileId !== null,
  });
}

/** The selected file's text; asked for only when the file has indexed content. */
export function useFileContent(repositoryId: string, fileId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: fileContentQueryKey(repositoryId, fileId ?? 'none'),
    queryFn: ({ signal }) => fetchFileContent(repositoryId, fileId ?? '', signal),
    enabled: enabled && fileId !== null,
  });
}

/** What a file imports. */
export function useFileDependencies(repositoryId: string, fileId: string) {
  return useQuery({
    queryKey: fileDependenciesQueryKey(repositoryId, fileId),
    queryFn: ({ signal }) => fetchFileDependencies(repositoryId, fileId, signal),
  });
}

/** The files that import the selected file. */
export function useFileDependents(repositoryId: string, fileId: string) {
  return useQuery({
    queryKey: fileDependentsQueryKey(repositoryId, fileId),
    queryFn: ({ signal }) => fetchFileDependents(repositoryId, fileId, signal),
  });
}

/** One symbol with its documentation and its uses. */
export function useSymbol(repositoryId: string, symbolId: string | null) {
  return useQuery({
    queryKey: symbolQueryKey(repositoryId, symbolId ?? 'none'),
    queryFn: ({ signal }) => fetchSymbol(repositoryId, symbolId ?? '', signal),
    enabled: symbolId !== null,
  });
}

/** The value as it was `delayMs` ago, so a request is not sent for every keystroke. */
export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebounced(value);
    }, delayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [value, delayMs]);
  return debounced;
}

/** Symbols matching what was typed. Idle until enough was typed; keeps the last list while loading. */
export function useSymbolSearch(repositoryId: string, text: string) {
  const query = useDebouncedValue(text.trim(), SYMBOL_SEARCH_DELAY_MS);
  const enabled = query.length >= SYMBOL_SEARCH_MIN_LENGTH;
  const result = useQuery({
    queryKey: symbolSearchQueryKey(repositoryId, query),
    queryFn: ({ signal }) => searchSymbols(repositoryId, query, signal),
    enabled,
    placeholderData: keepPreviousData,
  });
  return { ...result, enabled, query };
}
