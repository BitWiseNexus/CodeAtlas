import type {
  FileContent,
  FileDetail,
  FileEntry,
  FileTree,
  IndexRun,
  IndexRunDetail,
  Repository,
  SymbolDetail,
  SymbolMatch,
  SymbolSummary,
} from '@codeatlas/shared';

/** A connected repository as the API returns it, before anything was indexed. */
export const REPOSITORY: Repository = {
  id: '0193a5c2-7b1e-7c3a-9f00-00000000aaaa',
  fullName: 'octocat/Hello-World',
  isPrivate: false,
  description: 'My first repository',
  primaryLanguage: 'TypeScript',
  defaultBranch: 'main',
  trackedBranch: 'main',
  status: 'pending',
  indexedCommitSha: null,
  lastIndexedAt: null,
  fileCount: 0,
  symbolCount: 0,
  chunkCount: 0,
  aiProcessingAcknowledged: false,
  htmlUrl: 'https://github.com/octocat/Hello-World',
  createdAt: '2026-12-06T10:00:00.000Z',
  latestRun: null,
};

export const QUEUED_RUN: IndexRun = {
  id: '0193a5c2-7b1e-7c3a-9f00-0000000000c1',
  type: 'full',
  trigger: 'initial',
  status: 'queued',
  stage: null,
  headCommitSha: null,
  filesTotal: 0,
  filesProcessed: 0,
  filesChanged: 0,
  errorCode: null,
  errorMessage: null,
  createdAt: '2026-12-06T10:00:00.000Z',
  startedAt: null,
  finishedAt: null,
};

export const RUNNING_RUN: IndexRun = {
  ...QUEUED_RUN,
  status: 'running',
  stage: 'filtering',
  headCommitSha: '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d',
  filesTotal: 200,
  filesProcessed: 50,
  startedAt: '2026-12-06T10:00:01.000Z',
};

export const COMPLETED_RUN: IndexRun = {
  ...RUNNING_RUN,
  status: 'completed',
  stage: null,
  filesProcessed: 200,
  filesChanged: 200,
  finishedAt: '2026-12-06T10:00:43.000Z',
};

export const FAILED_RUN: IndexRun = {
  ...QUEUED_RUN,
  status: 'failed',
  errorCode: 'BRANCH_NOT_FOUND',
  errorMessage: 'The tracked branch does not exist in the repository.',
  startedAt: '2026-12-06T10:00:01.000Z',
  finishedAt: '2026-12-06T10:00:02.000Z',
};

export function detailOf(
  run: IndexRun,
  files: IndexRunDetail['files'] = { indexable: 0, skipped: [] },
): IndexRunDetail {
  return { ...run, files };
}

export const COMPLETED_DETAIL: IndexRunDetail = detailOf(COMPLETED_RUN, {
  indexable: 150,
  skipped: [
    { reason: 'excluded_directory', count: 40 },
    { reason: 'binary', count: 9 },
    { reason: 'secret_file', count: 1 },
  ],
});

// ── File explorer ───────────────────────────────────────────────────────────

const FILE_ID = '0193a5c2-7b1e-7c3a-9f00-0000000000f1';
const ENV_ID = '0193a5c2-7b1e-7c3a-9f00-0000000000f2';
const README_ID = '0193a5c2-7b1e-7c3a-9f00-0000000000f3';
const GREETER_ID = '0193a5c2-7b1e-7c3a-9f00-0000000000a1';
const GREET_ID = '0193a5c2-7b1e-7c3a-9f00-0000000000a2';
const MAKE_ID = '0193a5c2-7b1e-7c3a-9f00-0000000000a3';

export const SERVICE_ENTRY: FileEntry = {
  type: 'file',
  id: FILE_ID,
  name: 'service.ts',
  path: 'src/service.ts',
  language: 'TypeScript',
  sizeBytes: 260,
  lineCount: 12,
  parseStatus: 'parsed',
  skipReason: null,
};

export const ENV_ENTRY: FileEntry = {
  type: 'file',
  id: ENV_ID,
  name: '.env',
  path: '.env',
  language: null,
  sizeBytes: 31,
  lineCount: 1,
  parseStatus: 'skipped',
  skipReason: 'secret_file',
};

export const README_ENTRY: FileEntry = {
  type: 'file',
  id: README_ID,
  name: 'README.md',
  path: 'README.md',
  language: 'Markdown',
  sizeBytes: 30,
  lineCount: 3,
  parseStatus: 'fallback',
  skipReason: null,
};

export const ROOT_TREE: FileTree = {
  path: '',
  entries: [{ type: 'directory', name: 'src', path: 'src', fileCount: 1 }, ENV_ENTRY, README_ENTRY],
};

export const SRC_TREE: FileTree = { path: 'src', entries: [SERVICE_ENTRY] };

export const SERVICE_SOURCE = [
  "import { helper } from './helper';",
  '',
  '/** Greets people. */',
  'export class Greeter {',
  '  greet(): string {',
  "    return helper('<b>you</b>');",
  '  }',
  '}',
  '',
  'export function make(): Greeter {',
  '  return new Greeter();',
  '}',
].join('\n');

export const GREETER_SYMBOL: SymbolSummary = {
  id: GREETER_ID,
  name: 'Greeter',
  qualifiedName: 'Greeter',
  kind: 'class',
  signature: 'class Greeter',
  startLine: 4,
  endLine: 8,
  isExported: true,
  parentSymbolId: null,
};

export const GREET_SYMBOL: SymbolSummary = {
  id: GREET_ID,
  name: 'greet',
  qualifiedName: 'Greeter.greet',
  kind: 'method',
  signature: 'greet(): string',
  startLine: 5,
  endLine: 7,
  isExported: true,
  parentSymbolId: GREETER_ID,
};

export const MAKE_SYMBOL: SymbolSummary = {
  id: MAKE_ID,
  name: 'make',
  qualifiedName: 'make',
  kind: 'function',
  signature: 'function make(): Greeter',
  startLine: 10,
  endLine: 12,
  isExported: true,
  parentSymbolId: null,
};

export const FILE_DETAIL: FileDetail = {
  id: FILE_ID,
  name: 'service.ts',
  path: 'src/service.ts',
  language: 'TypeScript',
  sizeBytes: 260,
  lineCount: 12,
  parseStatus: 'parsed',
  skipReason: null,
  symbols: [GREETER_SYMBOL, GREET_SYMBOL, MAKE_SYMBOL],
  chunks: [
    {
      id: '0193a5c2-7b1e-7c3a-9f00-0000000000b1',
      chunkType: 'module_preamble',
      startLine: 1,
      endLine: 2,
      symbolId: null,
      tokenEstimate: 9,
    },
    {
      id: '0193a5c2-7b1e-7c3a-9f00-0000000000b2',
      chunkType: 'class',
      startLine: 3,
      endLine: 9,
      symbolId: GREETER_ID,
      tokenEstimate: 31,
    },
    {
      id: '0193a5c2-7b1e-7c3a-9f00-0000000000b3',
      chunkType: 'function',
      startLine: 10,
      endLine: 12,
      symbolId: MAKE_ID,
      tokenEstimate: 1234,
    },
  ],
};

export const ENV_DETAIL: FileDetail = {
  id: ENV_ID,
  name: '.env',
  path: '.env',
  language: null,
  sizeBytes: 31,
  lineCount: 1,
  parseStatus: 'skipped',
  skipReason: 'secret_file',
  symbols: [],
  chunks: [],
};

export const FILE_CONTENT: FileContent = {
  fileId: FILE_ID,
  path: 'src/service.ts',
  language: 'TypeScript',
  lineCount: 12,
  content: SERVICE_SOURCE,
};

const SERVICE_FILE = { id: FILE_ID, path: 'src/service.ts', language: 'TypeScript' };

export const GREETER_MATCH: SymbolMatch = { ...GREETER_SYMBOL, file: SERVICE_FILE };
export const GREET_MATCH: SymbolMatch = { ...GREET_SYMBOL, file: SERVICE_FILE };

export const GREETER_DETAIL: SymbolDetail = {
  ...GREETER_MATCH,
  docstring: 'Greets people.',
  parent: null,
  children: [GREET_SYMBOL],
};

export const GREET_DETAIL: SymbolDetail = {
  ...GREET_MATCH,
  docstring: null,
  parent: GREETER_SYMBOL,
  children: [],
};
