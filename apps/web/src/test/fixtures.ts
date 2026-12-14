import type {
  AiUsage,
  AnalysisRun,
  ArchitectureData,
  Artifact,
  ChatCitation,
  ChatMessage,
  ChatSession,
  ChatSessionDetail,
  DependencyGraph,
  FileContent,
  FileDependencies,
  FileDependents,
  FileDetail,
  FileEntry,
  FileRef,
  FileTree,
  Impact,
  IndexRun,
  IndexRunDetail,
  Repository,
  SearchResponse,
  SearchResult,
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
  lastPushAt: null,
  accessRevokedAt: null,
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
  chunksTotal: 0,
  chunksEmbedded: 0,
  waitingUntil: null,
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

/** The index is stored; its chunks are being embedded. */
export const EMBEDDING_RUN: IndexRun = {
  ...RUNNING_RUN,
  stage: 'embedding',
  filesProcessed: 200,
  filesChanged: 200,
  chunksTotal: 400,
  chunksEmbedded: 120,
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
const HELPER_FILE_ID = '0193a5c2-7b1e-7c3a-9f00-0000000000f4';
const MAIN_FILE_ID = '0193a5c2-7b1e-7c3a-9f00-0000000000f5';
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

const SERVICE_FILE: FileRef = { id: FILE_ID, path: 'src/service.ts', language: 'TypeScript' };
export const HELPER_FILE: FileRef = {
  id: HELPER_FILE_ID,
  path: 'src/helper.ts',
  language: 'TypeScript',
};
export const MAIN_FILE: FileRef = { id: MAIN_FILE_ID, path: 'src/main.ts', language: 'TypeScript' };

export const HELPER_SYMBOL: SymbolSummary = {
  id: '0193a5c2-7b1e-7c3a-9f00-0000000000a4',
  name: 'helper',
  qualifiedName: 'helper',
  kind: 'function',
  signature: 'function helper(text: string): string',
  startLine: 1,
  endLine: 3,
  isExported: true,
  parentSymbolId: null,
};

export const GREETER_MATCH: SymbolMatch = { ...GREETER_SYMBOL, file: SERVICE_FILE };
export const GREET_MATCH: SymbolMatch = { ...GREET_SYMBOL, file: SERVICE_FILE };

export const GREETER_DETAIL: SymbolDetail = {
  ...GREETER_MATCH,
  docstring: 'Greets people.',
  parent: null,
  children: [GREET_SYMBOL],
  callers: [
    {
      kind: 'instantiate',
      resolution: 'same_file',
      name: 'Greeter',
      line: 11,
      symbol: MAKE_SYMBOL,
      file: SERVICE_FILE,
    },
    // Used outside any symbol, and found by its name alone.
    {
      kind: 'type_ref',
      resolution: 'name_match',
      name: 'Greeter',
      line: 3,
      symbol: null,
      file: MAIN_FILE,
    },
  ],
  callerCount: 2,
  callees: [],
  calleeCount: 0,
};

export const GREET_DETAIL: SymbolDetail = {
  ...GREET_MATCH,
  docstring: null,
  parent: GREETER_SYMBOL,
  children: [],
  callers: [],
  callerCount: 0,
  callees: [
    {
      kind: 'call',
      resolution: 'import_resolved',
      name: 'helper',
      line: 6,
      symbol: HELPER_SYMBOL,
      file: HELPER_FILE,
    },
    {
      kind: 'call',
      resolution: 'unresolved',
      name: 'console.log',
      line: 6,
      symbol: null,
      file: null,
    },
  ],
  calleeCount: 2,
};

export const FILE_DEPENDENCIES: FileDependencies = {
  fileId: FILE_ID,
  files: [
    {
      file: HELPER_FILE,
      specifiers: ['./helper'],
      kinds: ['import'],
      importedNames: ['helper', 'format as fmt'],
      line: 1,
    },
  ],
  packages: [
    {
      name: 'react',
      specifiers: ['react'],
      kinds: ['import'],
      importedNames: ['default as React'],
      line: 2,
    },
  ],
  unresolved: [{ specifier: './missing', kinds: ['import'], importedNames: [], line: 3 }],
};

export const FILE_DEPENDENTS: FileDependents = {
  fileId: FILE_ID,
  depth: 1,
  files: [{ file: MAIN_FILE, distance: 1 }],
  truncated: false,
};

// ── Search ──────────────────────────────────────────────────────────────────

/** A result inside a symbol, found by meaning and by words. */
export const GREETER_RESULT: SearchResult = {
  chunkId: '0193a5c2-7b1e-7c3a-9f00-0000000000e1',
  fileId: FILE_ID,
  path: 'src/service.ts',
  language: 'TypeScript',
  startLine: 3,
  endLine: 9,
  symbol: { id: GREETER_ID, qualifiedName: 'Greeter', kind: 'class' },
  snippet: 'export class Greeter {\n  greet(): string {\n    return helper(this.name);',
  snippetStartLine: 4,
  score: 0.0325,
  matchedBy: ['vector', 'lexical'],
};

/** A result outside any symbol, whose text looks like markup. */
export const README_RESULT: SearchResult = {
  chunkId: '0193a5c2-7b1e-7c3a-9f00-0000000000e2',
  fileId: README_ID,
  path: 'README.md',
  language: 'Markdown',
  startLine: 1,
  endLine: 3,
  symbol: null,
  snippet: '# Hello\n\n<img src=x onerror=alert(1)> greets people',
  snippetStartLine: 1,
  score: 0.0164,
  matchedBy: ['lexical'],
};

export const SEARCH_RESPONSE: SearchResponse = {
  data: [GREETER_RESULT, README_RESULT],
  meta: { mode: 'hybrid', semantic: 'used', embeddedChunks: 1234, totalChunks: 1234 },
};

export const AI_USAGE: AiUsage = {
  configured: true,
  resetsAt: '2026-12-08T08:00:00.000Z',
  roles: [
    {
      role: 'fast',
      model: 'gemini-3.5-flash-lite',
      requestsToday: 0,
      tokensToday: 0,
      limits: { requestsPerMinute: 15, tokensPerMinute: 250_000, requestsPerDay: 500 },
      blockedUntil: null,
    },
    {
      role: 'embedding',
      model: 'gemini-embedding-2',
      requestsToday: 412,
      tokensToday: 98_000,
      limits: { requestsPerMinute: 100, tokensPerMinute: 30_000, requestsPerDay: 1000 },
      blockedUntil: null,
    },
  ],
};

// ── Chat ────────────────────────────────────────────────────────────────────

export const CHAT_SESSION: ChatSession = {
  id: '0193a5c2-7b1e-7c3a-9f00-0000000000d1',
  repositoryId: REPOSITORY.id,
  title: 'How are people greeted?',
  scope: null,
  createdAt: '2026-12-08T09:00:00.000Z',
  updatedAt: '2026-12-08T09:00:12.000Z',
};

/** The `Greeter` class of `SERVICE_SOURCE`, lines 4–8. */
export const GREETER_CITATION: ChatCitation = {
  ref: 'S1',
  chunkId: '0193a5c2-7b1e-7c3a-9f00-0000000000e1',
  path: 'src/service.ts',
  startLine: 4,
  endLine: 8,
};

export const CHAT_QUESTION: ChatMessage = {
  id: '0193a5c2-7b1e-7c3a-9f00-0000000000d2',
  role: 'user',
  content: 'How are people greeted?',
  status: 'complete',
  citations: [],
  grounded: null,
  commitSha: null,
  model: null,
  inputTokens: null,
  outputTokens: null,
  createdAt: '2026-12-08T09:00:00.000Z',
};

export const CHAT_ANSWER: ChatMessage = {
  id: '0193a5c2-7b1e-7c3a-9f00-0000000000d3',
  role: 'assistant',
  content: 'The `Greeter` class greets people [S1].',
  status: 'complete',
  citations: [GREETER_CITATION],
  grounded: true,
  commitSha: '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d',
  model: 'gemini-3.5-flash-lite',
  inputTokens: 2400,
  outputTokens: 60,
  createdAt: '2026-12-08T09:00:12.000Z',
};

export const CHAT_SESSION_DETAIL: ChatSessionDetail = {
  ...CHAT_SESSION,
  messages: [CHAT_QUESTION, CHAT_ANSWER],
};

// ── Architecture ────────────────────────────────────────────────────────────

/** The directory graph of a small monorepo, as `GET …/graph?level=directory&depth=2` answers. */
export const DIRECTORY_GRAPH: DependencyGraph = {
  level: 'directory',
  pathPrefix: '',
  nodes: [
    {
      id: 'apps/api',
      type: 'directory',
      path: 'apps/api',
      fileId: null,
      language: null,
      fileCount: 40,
      outgoing: 12,
      incoming: 0,
    },
    {
      id: 'packages/shared',
      type: 'directory',
      path: 'packages/shared',
      fileId: null,
      language: null,
      fileCount: 9,
      outgoing: 0,
      incoming: 19,
    },
    {
      id: 'apps/web',
      type: 'directory',
      path: 'apps/web',
      fileId: null,
      language: null,
      fileCount: 30,
      outgoing: 7,
      incoming: 0,
    },
    {
      id: '',
      type: 'directory',
      path: '',
      fileId: null,
      language: null,
      fileCount: 2,
      outgoing: 0,
      incoming: 0,
    },
  ],
  edges: [
    { source: 'apps/web', target: 'packages/shared', weight: 7 },
    { source: 'apps/api', target: 'packages/shared', weight: 12 },
  ],
  truncated: false,
};

/** The same repository as its labelled, stored diagram describes it. */
export const ARCHITECTURE_DATA: ArchitectureData = {
  pathPrefix: '',
  depth: 2,
  nodes: [
    {
      key: 'n0',
      path: '',
      label: 'Workspace config (files in the root)',
      name: 'Workspace config',
      description: null,
      fileCount: 2,
      incoming: 0,
      outgoing: 0,
    },
    {
      key: 'n1',
      path: 'apps/api',
      label: 'HTTP API (apps/api)',
      name: 'HTTP API',
      description: 'Serves the REST endpoints.',
      fileCount: 40,
      incoming: 0,
      outgoing: 12,
    },
    {
      key: 'n2',
      path: 'apps/web',
      label: 'Web app (apps/web)',
      name: 'Web app',
      description: null,
      fileCount: 30,
      incoming: 0,
      outgoing: 7,
    },
    {
      key: 'n3',
      path: 'packages/shared',
      label: 'Shared types (packages/shared)',
      name: 'Shared types',
      description: 'Schemas both apps use.',
      fileCount: 9,
      incoming: 19,
      outgoing: 0,
    },
  ],
  edges: [
    { source: 'apps/api', target: 'packages/shared', weight: 12 },
    { source: 'apps/web', target: 'packages/shared', weight: 7 },
  ],
  groups: [
    { key: 'g0', name: 'Applications', description: 'What runs.', nodes: ['apps/api', 'apps/web'] },
    { key: 'g1', name: 'Libraries', description: null, nodes: ['packages/shared'] },
  ],
  externalPackages: [
    { name: 'zod', imports: 31, files: 22 },
    { name: 'react', imports: 28, files: 1 },
  ],
  truncated: false,
  labelling: 'labelled',
  narrative: 'Both applications depend on the shared types.\nThe API appears to serve the web app.',
};

export const ARCHITECTURE_ARTIFACT: Artifact = {
  id: '0193a5c2-7b1e-7c3a-9f00-0000000000d1',
  type: 'architecture_diagram',
  scopeKey: '',
  title: 'Architecture of octocat/Hello-World',
  format: 'mermaid',
  status: 'ready',
  stale: false,
  commitSha: '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d',
  model: 'gemini-3.5-flash-lite',
  createdAt: '2026-12-08T09:00:00.000Z',
  updatedAt: '2026-12-08T09:00:07.000Z',
  content: [
    'flowchart LR',
    '  subgraph g0["Applications"]',
    '    n1["HTTP API (apps/api)"]',
    '    n2["Web app (apps/web)"]',
    '  end',
    '  subgraph g1["Libraries"]',
    '    n3["Shared types (packages/shared)"]',
    '  end',
    '  n0["Workspace config (files in the root)"]',
    '  n1 -->|12| n3',
    '  n2 -->|7| n3',
    '',
  ].join('\n'),
  data: ARCHITECTURE_DATA,
};

export const ARCHITECTURE_RUN_QUEUED: AnalysisRun = {
  id: '0193a5c2-7b1e-7c3a-9f00-0000000000e1',
  type: 'architecture',
  scope: null,
  status: 'queued',
  progressDone: 0,
  progressTotal: 3,
  commitSha: null,
  errorCode: null,
  errorMessage: null,
  artifactId: null,
  createdAt: '2026-12-09T10:00:00.000Z',
  startedAt: null,
  finishedAt: null,
};

export const ARCHITECTURE_RUN_RUNNING: AnalysisRun = {
  ...ARCHITECTURE_RUN_QUEUED,
  status: 'running',
  progressDone: 1,
  commitSha: '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d',
  startedAt: '2026-12-09T10:00:01.000Z',
};

export const ARCHITECTURE_RUN_COMPLETED: AnalysisRun = {
  ...ARCHITECTURE_RUN_RUNNING,
  status: 'completed',
  progressDone: 3,
  artifactId: ARCHITECTURE_ARTIFACT.id,
  finishedAt: '2026-12-09T10:00:08.000Z',
};

export const ARCHITECTURE_RUN_FAILED: AnalysisRun = {
  ...ARCHITECTURE_RUN_RUNNING,
  status: 'failed',
  errorCode: 'INTERNAL_ERROR',
  errorMessage: 'An unexpected error occurred during the analysis.',
  finishedAt: '2026-12-09T10:00:03.000Z',
};

/** A file in the repository root, three imports from the helper. */
export const INDEX_FILE: FileRef = {
  id: '0193a5c2-7b1e-7c3a-9f00-0000000000f6',
  path: 'index.ts',
  language: 'TypeScript',
};

/** What may be affected when `src/helper.ts` changes: the service, the entry point, the root file. */
export const IMPACT: Impact = {
  commitSha: '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d',
  maxDepth: 3,
  changed: [HELPER_FILE],
  unknownPaths: [],
  affected: [
    {
      file: SERVICE_FILE,
      distance: 1,
      module: 'src',
      via: {
        file: HELPER_FILE,
        specifiers: ['./helper'],
        kinds: ['import'],
        importedNames: ['helper'],
        line: 1,
      },
      otherRoutes: 0,
      uses: [{ name: 'helper', kind: 'call' }],
      useCount: 1,
    },
    {
      file: MAIN_FILE,
      distance: 2,
      module: 'src',
      via: {
        file: SERVICE_FILE,
        specifiers: ['./service'],
        kinds: ['import'],
        importedNames: ['Greeter', 'makeGreeter'],
        line: 2,
      },
      otherRoutes: 1,
      uses: [
        { name: 'Greeter', kind: 'instantiate' },
        { name: 'Greeter.greet', kind: 'call' },
      ],
      useCount: 4,
    },
    {
      file: INDEX_FILE,
      distance: 3,
      module: '',
      via: {
        file: MAIN_FILE,
        specifiers: ['./src/main'],
        kinds: ['reexport'],
        importedNames: [],
        line: 5,
      },
      otherRoutes: 0,
      uses: [],
      useCount: 0,
    },
  ],
  affectedCount: 3,
  distances: [
    { distance: 1, files: 1 },
    { distance: 2, files: 1 },
    { distance: 3, files: 1 },
  ],
  modules: [
    { path: 'src', files: 2, nearest: 1 },
    { path: '', files: 1, nearest: 3 },
  ],
  truncated: false,
  explanation: { status: 'not_requested', summary: null, notes: [], model: null },
};

/** The same result with a model's account of it. */
export const IMPACT_EXPLAINED: Impact = {
  ...IMPACT,
  explanation: {
    status: 'generated',
    summary: 'The service and the entry point may be affected through src/service.ts.',
    notes: [
      { fileId: HELPER_FILE.id, note: 'Every listed file reaches the change through it.' },
      { fileId: MAIN_FILE.id, note: 'It appears to be the entry point.' },
    ],
    model: 'gemini-3.5-flash-lite',
  },
};
