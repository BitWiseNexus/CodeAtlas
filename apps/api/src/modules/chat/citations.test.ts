import type { ChatCitation } from '@codeatlas/shared';
import { describe, expect, it } from 'vitest';
import { validateCitations } from './citations.js';

const SOURCES: ChatCitation[] = [
  {
    ref: 'S1',
    chunkId: '00000000-0000-7000-8000-000000000001',
    path: 'src/auth/session.ts',
    startLine: 2,
    endLine: 6,
  },
  {
    ref: 'S2',
    chunkId: '00000000-0000-7000-8000-000000000002',
    path: 'src/billing/invoice.ts',
    startLine: 1,
    endLine: 3,
  },
];

describe('validateCitations', () => {
  it('keeps citations of provided sources and lists them in the order they are first cited', () => {
    const result = validateCitations(
      'Totals are summed [S2]. Sessions renew [S1] here [S2].',
      SOURCES,
    );

    expect(result.content).toBe('Totals are summed [S2]. Sessions renew [S1] here [S2].');
    expect(result.citations).toEqual([SOURCES[1], SOURCES[0]]);
    expect(result.grounded).toBe(true);
  });

  it('strips citations of sources that were not provided', () => {
    const result = validateCitations(
      'Renewed in refreshToken [S1]. Also in a helper [S7].',
      SOURCES,
    );

    expect(result.content).toBe('Renewed in refreshToken [S1]. Also in a helper.');
    expect(result.citations.map((citation) => citation.ref)).toEqual(['S1']);
  });

  it('keeps the known part of a group', () => {
    const result = validateCitations('Both [S1, S9, S2].', SOURCES);

    expect(result.content).toBe('Both [S1][S2].');
    expect(result.citations.map((citation) => citation.ref)).toEqual(['S1', 'S2']);
  });

  it('is not grounded when nothing it cites was provided', () => {
    const result = validateCitations('It is probably in utils.ts [S3] or [S12].', SOURCES);

    expect(result).toEqual({
      content: 'It is probably in utils.ts or.',
      citations: [],
      grounded: false,
    });
  });

  it('is not grounded without any citation', () => {
    expect(validateCitations('No idea.', SOURCES)).toEqual({
      content: 'No idea.',
      citations: [],
      grounded: false,
    });
  });

  it('takes path and lines from the sources, whatever the text says about them', () => {
    const result = validateCitations('See src/other.ts:99 [S1].', SOURCES);

    expect(result.citations).toEqual([SOURCES[0]]);
  });
});
