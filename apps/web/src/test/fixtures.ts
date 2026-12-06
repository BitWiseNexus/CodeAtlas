import type { IndexRun, IndexRunDetail, Repository } from '@codeatlas/shared';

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
