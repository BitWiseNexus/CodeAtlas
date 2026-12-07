import { describe, expect, it } from 'vitest';
import { nextPacificMidnight, pacificDay } from './pacific.js';

describe('pacificDay', () => {
  it('names the day in Los Angeles, not in UTC', () => {
    // 06:30 UTC on 2 March is still the evening of 1 March on the Pacific coast.
    expect(pacificDay(new Date('2026-03-02T06:30:00Z'))).toBe('2026-03-01');
    expect(pacificDay(new Date('2026-03-02T08:00:00Z'))).toBe('2026-03-02');
  });

  it('follows daylight saving time', () => {
    // In July midnight Pacific is 07:00 UTC, not 08:00.
    expect(pacificDay(new Date('2026-07-10T06:59:59Z'))).toBe('2026-07-09');
    expect(pacificDay(new Date('2026-07-10T07:00:00Z'))).toBe('2026-07-10');
  });
});

describe('nextPacificMidnight', () => {
  it('is 08:00 UTC in winter and 07:00 UTC in summer', () => {
    expect(nextPacificMidnight(new Date('2026-12-07T15:45:00Z')).toISOString()).toBe(
      '2026-12-08T08:00:00.000Z',
    );
    expect(nextPacificMidnight(new Date('2026-07-10T15:45:00Z')).toISOString()).toBe(
      '2026-07-11T07:00:00.000Z',
    );
  });

  it('is a full day away at midnight itself', () => {
    expect(nextPacificMidnight(new Date('2026-12-08T08:00:00Z')).toISOString()).toBe(
      '2026-12-09T08:00:00.000Z',
    );
  });

  it('is exact on the days the clocks change', () => {
    // 8 March 2026 has 23 hours on the Pacific coast, 1 November 2026 has 25.
    expect(nextPacificMidnight(new Date('2026-03-08T09:00:00Z')).toISOString()).toBe(
      '2026-03-09T07:00:00.000Z',
    );
    expect(nextPacificMidnight(new Date('2026-11-01T07:30:00Z')).toISOString()).toBe(
      '2026-11-02T08:00:00.000Z',
    );
  });

  it('is always later than the moment asked about and names the next day', () => {
    for (const moment of [
      '2026-01-01T00:00:00Z',
      '2026-06-15T12:34:56.789Z',
      '2026-12-31T23:59:59Z',
    ]) {
      const from = new Date(moment);
      const midnight = nextPacificMidnight(from);
      expect(midnight.getTime()).toBeGreaterThan(from.getTime());
      expect(pacificDay(midnight)).not.toBe(pacificDay(from));
      expect(pacificDay(new Date(midnight.getTime() - 1))).toBe(pacificDay(from));
    }
  });
});
