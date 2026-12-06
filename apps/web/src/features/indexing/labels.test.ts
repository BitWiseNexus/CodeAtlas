import { describe, expect, it } from 'vitest';
import { COMPLETED_RUN, QUEUED_RUN, RUNNING_RUN } from '../../test/fixtures';
import { durationText, progressText, skipReasonLabel, triggerLabel } from './labels';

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
  });
});
