import { describe, expect, it } from 'vitest';
import { buildSnippet, snippetTerms } from './snippets.js';

function numbered(count: number, special: Record<number, string> = {}): string {
  return Array.from(
    { length: count },
    (_unused, index) => special[index + 1] ?? `line ${String(index + 1)}`,
  ).join('\n');
}

describe('snippetTerms', () => {
  it('takes the words of at least three letters, and the parts of names', () => {
    expect(snippetTerms('where is refreshToken used')).toEqual([
      'where',
      'refreshtoken',
      'refresh',
      'token',
      'used',
    ]);
    expect(snippetTerms('user_id')).toEqual(['user_id', 'user']);
    expect(snippetTerms('a of to')).toEqual([]);
  });
});

describe('buildSnippet', () => {
  it('shows eight lines around the line that matches, with the line it starts at', () => {
    const content = numbered(20, { 12: '  return refreshToken(session);' });

    const { snippet, startLine } = buildSnippet(content, 100, ['refreshtoken']);

    expect(snippet.split('\n')).toEqual([
      'line 10',
      'line 11',
      '  return refreshToken(session);',
      'line 13',
      'line 14',
      'line 15',
      'line 16',
      'line 17',
    ]);
    expect(startLine).toBe(109);
  });

  it('prefers the line with the most words of the query, and the first of equals', () => {
    const content = numbered(30, {
      3: 'const token = 1;',
      20: 'refresh the token here',
      25: 'refresh the token again',
    });

    const { startLine } = buildSnippet(content, 1, ['refresh', 'token']);

    expect(startLine).toBe(18);
  });

  it('shows the end of the chunk when the match is in its last lines', () => {
    const { snippet, startLine } = buildSnippet(numbered(20, { 20: 'needle' }), 50, ['needle']);

    expect(snippet.split('\n')).toHaveLength(8);
    expect(snippet.endsWith('needle')).toBe(true);
    expect(startLine).toBe(62);
  });

  it('shows the top of the chunk when no line matches', () => {
    const { snippet, startLine } = buildSnippet(numbered(20), 7, ['absent']);

    expect(snippet.split('\n')[0]).toBe('line 1');
    expect(snippet.split('\n')).toHaveLength(8);
    expect(startLine).toBe(7);
  });

  it('shows a short chunk whole, without blank lines at its end', () => {
    expect(buildSnippet('a\nb\n\n', 3, [])).toEqual({ snippet: 'a\nb', startLine: 3 });
  });

  it('cuts a very long line', () => {
    const { snippet } = buildSnippet(`short\n${'x'.repeat(500)}`, 1, []);

    const lines = snippet.split('\n');
    expect(lines[1]).toBe(`${'x'.repeat(200)}…`);
  });
});
