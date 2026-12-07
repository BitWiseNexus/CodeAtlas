import { describe, expect, it } from 'vitest';
import { relationshipNotes, selectSources, type ContextSource } from './context.js';
import type { Candidate } from './retrieval.js';

let counter = 0;

/** A chunk of `lines` lines starting at `startLine`, each line `<path>:<line>`. */
function chunk(
  path: string,
  startLine: number,
  lines: number,
  options: Partial<Omit<Candidate, 'path' | 'startLine' | 'endLine' | 'content'>> = {},
): Candidate {
  counter += 1;
  const endLine = startLine + lines - 1;
  return {
    chunkId: `00000000-0000-7000-8000-${String(counter).padStart(12, '0')}`,
    fileId: `file:${path}`,
    path,
    startLine,
    endLine,
    content: Array.from(
      { length: lines },
      (_, index) => `${path}:${String(startLine + index)}`,
    ).join('\n'),
    tokenEstimate: 100,
    symbolId: null,
    symbolName: null,
    score: 0.01,
    primary: true,
    matchedBy: ['lexical'],
    via: null,
    ...options,
  };
}

describe('selectSources', () => {
  it('takes the best candidates that fit into the budget, and passes over one that does not', () => {
    const best = chunk('a.ts', 1, 5, { score: 0.05, tokenEstimate: 300 });
    const tooLarge = chunk('b.ts', 1, 5, { score: 0.04, tokenEstimate: 600 });
    const small = chunk('c.ts', 1, 5, { score: 0.03, tokenEstimate: 100 });
    const last = chunk('d.ts', 1, 5, { score: 0.02, tokenEstimate: 100 });

    // 25 tokens of tag per source: 325 + 125 = 450 fit into 500; a third would not.
    const selected = selectSources([last, small, tooLarge, best], 500);

    expect(selected.sources.map((source) => source.path)).toEqual(['a.ts', 'c.ts']);
    expect(selected.usedTokens).toBe(450);
    expect(selected.usedTokens).toBeLessThanOrEqual(500);
    expect(selected.leftOut).toBe(2);
  });

  it('gives chunks reached through the graph at most their share of the budget', () => {
    const seed = chunk('a.ts', 1, 5, { score: 0.05, tokenEstimate: 175 });
    const related = [
      chunk('b.ts', 1, 5, { score: 0.04, primary: false, via: 'callee', matchedBy: [] }),
      chunk('c.ts', 1, 5, { score: 0.03, primary: false, via: 'caller', matchedBy: [] }),
      chunk('d.ts', 1, 5, { score: 0.02, primary: false, via: 'caller', matchedBy: [] }),
    ];
    const laterSeed = chunk('e.ts', 1, 5, { score: 0.001, tokenEstimate: 175 });

    // Budget 1,000: related chunks may use 350, which is two of 125.
    const selected = selectSources([seed, ...related, laterSeed], 1000);

    expect(selected.sources.map((source) => source.path)).toEqual(['a.ts', 'b.ts', 'c.ts', 'e.ts']);
    expect(selected.expandedTokens).toBe(250);
    expect(selected.sources.map((source) => source.primary)).toEqual([true, false, false, true]);
  });

  it('merges chunks of one file that touch or overlap, and keeps apart those that do not', () => {
    const first = chunk('a.ts', 1, 10, { score: 0.05, symbolId: 's1', symbolName: 'one' });
    const touching = chunk('a.ts', 11, 5, { score: 0.03, symbolId: 's2', symbolName: 'two' });
    // A text window that overlaps the one before by two lines.
    const overlapping = chunk('a.ts', 14, 4, { score: 0.02, primary: false, matchedBy: [] });
    const apart = chunk('a.ts', 30, 3, { score: 0.04 });

    const { sources } = selectSources([overlapping, apart, touching, first], 10_000);

    expect(sources).toHaveLength(2);
    const [merged, separate] = sources;
    expect(merged).toMatchObject({
      ref: 'S1',
      chunkId: first.chunkId,
      chunkIds: [first.chunkId, touching.chunkId, overlapping.chunkId],
      startLine: 1,
      endLine: 17,
      symbolIds: ['s1', 's2'],
      symbols: ['one', 'two'],
      primary: true,
      score: 0.05,
    });
    // Every line once, in order.
    expect(merged?.content.split('\n')).toEqual(
      Array.from({ length: 17 }, (_, index) => `a.ts:${String(index + 1)}`),
    );
    expect(separate).toMatchObject({ ref: 'S2', startLine: 30, endLine: 32 });
  });

  it('puts the files in order of their best chunk, each file by line, and numbers them so', () => {
    const lowInB = chunk('b.ts', 1, 3, { score: 0.01 });
    const highInB = chunk('b.ts', 40, 3, { score: 0.06 });
    const onlyInA = chunk('a.ts', 1, 3, { score: 0.05 });

    const { sources } = selectSources([onlyInA, lowInB, highInB], 10_000);

    expect(
      sources.map((source) => `${source.ref} ${source.path}:${String(source.startLine)}`),
    ).toEqual(['S1 b.ts:1', 'S2 b.ts:40', 'S3 a.ts:1']);
  });

  it('gives nothing for no candidates or no room', () => {
    expect(selectSources([], 1000).sources).toEqual([]);
    expect(selectSources([chunk('a.ts', 1, 3)], 0)).toMatchObject({ sources: [], leftOut: 1 });
  });
});

describe('relationshipNotes', () => {
  function source(
    ref: string,
    path: string,
    startLine: number,
    symbols: [string, string][],
  ): ContextSource {
    return {
      ref,
      chunkId: `chunk-${ref}`,
      chunkIds: [`chunk-${ref}`],
      fileId: `file:${path}`,
      path,
      startLine,
      endLine: startLine + 5,
      content: '',
      symbolIds: symbols.map(([id]) => id),
      symbols: symbols.map(([, name]) => name),
      primary: true,
      score: 0.01,
    };
  }

  const sources = [
    source('S1', 'src/auth/tokens.ts', 40, [['refresh', 'TokenService.refresh']]),
    source('S2', 'src/crypto.ts', 12, [['decrypt', 'decryptToken']]),
    source('S3', 'src/crypto.ts', 30, [['Cipher', 'Cipher']]),
  ];

  const places = [
    {
      id: 'refresh',
      fileId: 'file:src/auth/tokens.ts',
      qualifiedName: 'TokenService.refresh',
      startLine: 41,
    },
    { id: 'decrypt', fileId: 'file:src/crypto.ts', qualifiedName: 'decryptToken', startLine: 12 },
    { id: 'Cipher', fileId: 'file:src/crypto.ts', qualifiedName: 'Cipher', startLine: 31 },
  ];

  it('writes one line per use, worded as likely when it was matched by name only', () => {
    const notes = relationshipNotes(sources, {
      places,
      edges: [
        {
          sourceSymbolId: 'refresh',
          targetSymbolId: 'decrypt',
          kind: 'call',
          resolution: 'import_resolved',
        },
        {
          sourceSymbolId: 'decrypt',
          targetSymbolId: 'Cipher',
          kind: 'instantiate',
          resolution: 'name_match',
        },
        // A symbol outside the context is not mentioned.
        {
          sourceSymbolId: 'refresh',
          targetSymbolId: 'elsewhere',
          kind: 'call',
          resolution: 'same_file',
        },
      ],
      importers: [],
    });

    expect(notes).toEqual([
      'S1 TokenService.refresh calls S2 decryptToken (src/crypto.ts:12)',
      'S2 decryptToken appears to create S3 Cipher (src/crypto.ts:31)',
    ]);
  });

  it('names the files that import a file of the context, and how many more there are', () => {
    const notes = relationshipNotes(sources, {
      places: [],
      edges: [],
      importers: [
        { fileId: 'file:src/crypto.ts', importers: ['src/auth/tokens.ts', 'src/app.ts'], more: 3 },
      ],
    });

    expect(notes).toEqual([
      'src/crypto.ts (S2, S3) is imported by: src/auth/tokens.ts, src/app.ts and 3 more',
    ]);
  });
});
