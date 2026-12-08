import { describe, expect, it } from 'vitest';
import {
  COMPLETED_RUN,
  EMBEDDING_RUN,
  QUEUED_RUN,
  REPOSITORY,
  RUNNING_RUN,
} from '../../test/fixtures';
import {
  durationText,
  formatDateTime,
  progressText,
  purgeAfter,
  revokedDataText,
  runTypeLabel,
  skipReasonLabel,
  triggerLabel,
} from './labels';

describe('revoked repositories', () => {
  const revokedAt = '2026-12-01T10:00:00.000Z';
  const revoked = {
    ...REPOSITORY,
    status: 'access_revoked' as const,
    indexedCommitSha: 'a'.repeat(40),
    accessRevokedAt: revokedAt,
  };

  it('keeps the data for seven days after access was lost', () => {
    expect(purgeAfter(revokedAt)).toBe('2026-12-08T10:00:00.000Z');
  });

  it('says when the data will be deleted, and once it has been', () => {
    const before = Date.parse('2026-12-05T00:00:00.000Z');
    const after = Date.parse('2026-12-09T00:00:00.000Z');

    expect(revokedDataText(revoked, before)).toBe(
      `Its index and chats will be deleted after ${formatDateTime('2026-12-08T10:00:00.000Z')} unless access is restored.`,
    );
    expect(revokedDataText({ ...revoked, indexedCommitSha: null }, after)).toBe(
      'Its index and chats have been deleted; checking access again indexes it anew.',
    );
    expect(revokedDataText({ ...revoked, accessRevokedAt: null }, before)).toBeNull();
  });
});

describe('progressText', () => {
  it('says a queued run is waiting', () => {
    expect(progressText(QUEUED_RUN)).toBe('Waiting for a worker to pick it up…');
  });

  it('counts files received while downloading, without a total', () => {
    expect(
      progressText({ ...RUNNING_RUN, stage: 'fetching', filesTotal: 0, filesProcessed: 0 }),
    ).toBe('Downloading the repository…');
    expect(
      progressText({ ...RUNNING_RUN, stage: 'fetching', filesTotal: 0, filesProcessed: 120 }),
    ).toBe('Downloading the repository · 120 files so far');
  });

  it('shows how far the file check is', () => {
    expect(progressText(RUNNING_RUN)).toBe('Checking files · 50 of 200 files');
  });

  it('counts chunks, not files, while the code is being embedded', () => {
    expect(progressText(EMBEDDING_RUN)).toBe('Embedding code for search · 120 of 400 chunks');
    expect(progressText({ ...EMBEDDING_RUN, chunksTotal: 0, chunksEmbedded: 0 })).toBe(
      'Embedding code for search…',
    );
  });

  it('says until when a run waits for the AI quota', () => {
    const waitingUntil = '2026-12-08T08:00:00.000Z';
    expect(progressText({ ...EMBEDDING_RUN, waitingUntil })).toBe(
      `Embedding code for search · 120 of 400 chunks · waiting for the AI quota until ${formatDateTime(waitingUntil)}`,
    );
  });

  it('names the stage alone when there is nothing to count', () => {
    expect(progressText({ ...RUNNING_RUN, stage: 'finalizing', filesTotal: 0 })).toBe('Saving…');
  });
});

describe('durationText', () => {
  it('is null for a run that has not started', () => {
    expect(durationText(QUEUED_RUN)).toBeNull();
  });

  it('gives seconds, then minutes and seconds', () => {
    expect(durationText(COMPLETED_RUN)).toBe('42 s');
    expect(
      durationText({
        ...COMPLETED_RUN,
        startedAt: '2026-12-06T10:00:00.000Z',
        finishedAt: '2026-12-06T10:03:05.000Z',
      }),
    ).toBe('3 min 5 s');
  });

  it('measures a run in progress up to now', () => {
    const now = Date.parse('2026-12-06T10:00:11.000Z');
    expect(durationText(RUNNING_RUN, now)).toBe('10 s');
  });
});

describe('labels', () => {
  it('describes each reason a file is left out', () => {
    expect(skipReasonLabel('secret_file')).toBe('May contain secrets');
    expect(skipReasonLabel('excluded_directory')).toBe('In a dependency or build directory');
    expect(skipReasonLabel('too_large')).toBe('Too large');
  });

  it('shows a reason it does not know as it is', () => {
    expect(skipReasonLabel('quarantined')).toBe('quarantined');
  });

  it('describes why a run started', () => {
    expect(triggerLabel('initial')).toBe('When connected');
    expect(triggerLabel('manual')).toBe('Started by you');
    expect(triggerLabel('reconcile')).toBe('Newer commit found');
  });

  it('names what kind of run it was', () => {
    expect(runTypeLabel('full')).toBe('Full index');
    expect(runTypeLabel('incremental')).toBe('Sync');
  });
});
