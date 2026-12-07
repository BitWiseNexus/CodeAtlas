import { describe, expect, it } from 'vitest';
import { fuse } from './fusion.js';

describe('fuse', () => {
  it('puts a chunk found by two lists above one found by a single list', () => {
    const fused = fuse([
      { source: 'vector', ids: ['a', 'b', 'c'] },
      { source: 'lexical', ids: ['c', 'a'] },
    ]);

    expect(fused.map((result) => result.id)).toEqual(['a', 'c', 'b']);
    expect(fused[0]).toEqual({
      id: 'a',
      score: 1 / 61 + 1 / 62,
      matchedBy: ['vector', 'lexical'],
    });
    expect(fused[1]?.score).toBeCloseTo(1 / 63 + 1 / 61, 12);
    expect(fused[2]).toEqual({ id: 'b', score: 1 / 62, matchedBy: ['vector'] });
  });

  it('uses ranks only, so the lists need no comparable scores', () => {
    const first = fuse([
      { source: 'vector', ids: ['x', 'y'] },
      { source: 'lexical', ids: ['y', 'x'] },
    ]);
    // Each is first once and second once: a tie, settled by ID.
    expect(first.map((result) => result.id)).toEqual(['x', 'y']);
    expect(first[0]?.score).toBe(first[1]?.score);
  });

  it('orders equal scores by ID so the answer is stable', () => {
    expect(
      fuse([
        { source: 'vector', ids: ['b'] },
        { source: 'lexical', ids: ['a'] },
      ]).map((result) => result.id),
    ).toEqual(['a', 'b']);
  });

  it('prefers a chunk whose symbol was asked for by name over an equal one', () => {
    const fused = fuse([
      { source: 'vector', ids: ['a'] },
      { source: 'symbol', ids: ['b'] },
    ]);
    expect(fused.map((result) => result.id)).toEqual(['b', 'a']);
    expect(fused[0]?.score).toBeCloseTo(1 / 61 + 0.005, 12);
  });

  it('does not let a name alone outweigh two lists that agree', () => {
    const fused = fuse([
      { source: 'vector', ids: ['a'] },
      { source: 'lexical', ids: ['a'] },
      { source: 'symbol', ids: ['b'] },
    ]);
    expect(fused.map((result) => result.id)).toEqual(['a', 'b']);
  });

  it('counts a chunk once for a list it appears in twice', () => {
    expect(fuse([{ source: 'vector', ids: ['a', 'a'] }])).toEqual([
      { id: 'a', score: 1 / 61, matchedBy: ['vector'] },
    ]);
  });

  it('gives nothing for nothing', () => {
    expect(fuse([])).toEqual([]);
    expect(
      fuse([
        { source: 'vector', ids: [] },
        { source: 'lexical', ids: [] },
      ]),
    ).toEqual([]);
  });
});
