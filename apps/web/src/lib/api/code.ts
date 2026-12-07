import {
  fileContentResponseSchema,
  fileDependenciesResponseSchema,
  fileDependentsResponseSchema,
  fileDetailResponseSchema,
  fileTreeResponseSchema,
  symbolDetailResponseSchema,
  symbolSearchResponseSchema,
  type FileContent,
  type FileDependencies,
  type FileDependents,
  type FileDetail,
  type FileTree,
  type SymbolDetail,
  type SymbolMatch,
} from '@codeatlas/shared';
import { apiClient, parseResponse } from './client';
import { repositoryQueryKey } from './repositories';

/** How many symbols a search shows. */
export const SYMBOL_SEARCH_LIMIT = 20;

/** Everything read from a repository's index lives under this key. */
export function codeQueryKey(repositoryId: string) {
  return [...repositoryQueryKey(repositoryId), 'code'] as const;
}

/** Cache key of one level of the file tree; the root is the empty path. */
export function fileTreeQueryKey(repositoryId: string, path: string) {
  return [...codeQueryKey(repositoryId), 'tree', path] as const;
}

export function fileQueryKey(repositoryId: string, fileId: string) {
  return [...codeQueryKey(repositoryId), 'file', fileId] as const;
}

export function fileContentQueryKey(repositoryId: string, fileId: string) {
  return [...fileQueryKey(repositoryId, fileId), 'content'] as const;
}

export function fileDependenciesQueryKey(repositoryId: string, fileId: string) {
  return [...fileQueryKey(repositoryId, fileId), 'dependencies'] as const;
}

export function fileDependentsQueryKey(repositoryId: string, fileId: string) {
  return [...fileQueryKey(repositoryId, fileId), 'dependents'] as const;
}

export function symbolSearchQueryKey(repositoryId: string, text: string) {
  return [...codeQueryKey(repositoryId), 'symbol-search', text] as const;
}

export function symbolQueryKey(repositoryId: string, symbolId: string) {
  return [...codeQueryKey(repositoryId), 'symbol', symbolId] as const;
}

function filesPath(repositoryId: string): string {
  return `/repositories/${encodeURIComponent(repositoryId)}/files`;
}

function symbolsPath(repositoryId: string): string {
  return `/repositories/${encodeURIComponent(repositoryId)}/symbols`;
}

/** The directories and files directly inside `path`; the empty path is the root. */
export async function fetchFileTree(
  repositoryId: string,
  path: string,
  signal?: AbortSignal,
): Promise<FileTree> {
  const response = await apiClient.get<unknown>(filesPath(repositoryId), {
    ...(path === '' ? {} : { params: { path } }),
    ...(signal ? { signal } : {}),
  });
  return parseResponse(fileTreeResponseSchema, response).data;
}

/** A file with its symbol outline and the line ranges of its chunks. */
export async function fetchFile(
  repositoryId: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<FileDetail> {
  const response = await apiClient.get<unknown>(
    `${filesPath(repositoryId)}/${encodeURIComponent(fileId)}`,
    signal ? { signal } : {},
  );
  return parseResponse(fileDetailResponseSchema, response).data;
}

/** A file's text as it was indexed. Rejects with `UNSUPPORTED` for a file that was left out. */
export async function fetchFileContent(
  repositoryId: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<FileContent> {
  const response = await apiClient.get<unknown>(
    `${filesPath(repositoryId)}/${encodeURIComponent(fileId)}/content`,
    signal ? { signal } : {},
  );
  return parseResponse(fileContentResponseSchema, response).data;
}

/** The files and packages a file imports, and the imports that lead to no file. */
export async function fetchFileDependencies(
  repositoryId: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<FileDependencies> {
  const response = await apiClient.get<unknown>(
    `${filesPath(repositoryId)}/${encodeURIComponent(fileId)}/dependencies`,
    signal ? { signal } : {},
  );
  return parseResponse(fileDependenciesResponseSchema, response).data;
}

/** The files that import a file directly. */
export async function fetchFileDependents(
  repositoryId: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<FileDependents> {
  const response = await apiClient.get<unknown>(
    `${filesPath(repositoryId)}/${encodeURIComponent(fileId)}/dependents`,
    signal ? { signal } : {},
  );
  return parseResponse(fileDependentsResponseSchema, response).data;
}

/** Symbols whose name matches `text`, best matches first. */
export async function searchSymbols(
  repositoryId: string,
  text: string,
  signal?: AbortSignal,
): Promise<SymbolMatch[]> {
  const response = await apiClient.get<unknown>(symbolsPath(repositoryId), {
    params: { q: text, limit: SYMBOL_SEARCH_LIMIT },
    ...(signal ? { signal } : {}),
  });
  return parseResponse(symbolSearchResponseSchema, response).data;
}

/** One symbol with its documentation, its file, its parent, its members and its uses. */
export async function fetchSymbol(
  repositoryId: string,
  symbolId: string,
  signal?: AbortSignal,
): Promise<SymbolDetail> {
  const response = await apiClient.get<unknown>(
    `${symbolsPath(repositoryId)}/${encodeURIComponent(symbolId)}`,
    signal ? { signal } : {},
  );
  return parseResponse(symbolDetailResponseSchema, response).data;
}
