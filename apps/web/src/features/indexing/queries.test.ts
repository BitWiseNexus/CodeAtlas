import { describe, expect, it } from 'vitest';
import { COMPLETED_RUN, EMBEDDING_RUN, REPOSITORY, RUNNING_RUN } from '../../test/fixtures';
import {
  isBeingIndexed,
  RUN_POLL_INTERVAL_MS,
  runPollInterval,
  WAITING_POLL_INTERVAL_MS,
} from './queries';

describe('isBeingIndexed', () => {
  it('keeps watching a repository whose run is still embedding, although it is ready', () => {
    expect(isBeingIndexed({ ...REPOSITORY, status: 'ready', latestRun: EMBEDDING_RUN })).toBe(true);
    expect(isBeingIndexed({ ...REPOSITORY, status: 'ready', latestRun: COMPLETED_RUN })).toBe(
      false,
    );
  });
});

describe('runPollInterval', () => {
  it('looks often while a run works', () => {
    expect(runPollInterval(RUNNING_RUN)).toBe(RUN_POLL_INTERVAL_MS);
    expect(runPollInterval(EMBEDDING_RUN)).toBe(RUN_POLL_INTERVAL_MS);
    expect(runPollInterval(null)).toBe(RUN_POLL_INTERVAL_MS);
    expect(runPollInterval(undefined)).toBe(RUN_POLL_INTERVAL_MS);
  });

  it('looks seldom while a run only waits for the AI quota', () => {
    expect(runPollInterval({ ...EMBEDDING_RUN, waitingUntil: '2026-12-08T08:00:00.000Z' })).toBe(
      WAITING_POLL_INTERVAL_MS,
    );
    expect(WAITING_POLL_INTERVAL_MS).toBeGreaterThan(RUN_POLL_INTERVAL_MS);
  });
});
