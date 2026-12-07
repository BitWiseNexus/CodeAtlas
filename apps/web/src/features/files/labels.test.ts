import { describe, expect, it } from 'vitest';
import {
  ancestorDirectories,
  chunkTypeLabel,
  lineCountText,
  parseLineRange,
  parseStatusText,
  referenceKindLabel,
  resolutionLabel,
  symbolKindLabel,
} from './labels';

describe('parseStatusText', () => {
  it('says how a file was indexed', () => {
    expect(parseStatusText('parsed', null)).toBe('Parsed');
    expect(parseStatusText('fallback', null)).toBe('Indexed as text');
    expect(parseStatusText('pending', null)).toBe('Waiting to be indexed');
    expect(parseStatusText('error', null)).toBe('Could not be indexed');
  });

  it('gives the reason a file was left out, in words where it knows them', () => {
    expect(parseStatusText('skipped', 'binary')).toBe('Not indexed: Binary file');
    expect(parseStatusText('skipped', 'some_new_reason')).toBe('Not indexed: some_new_reason');
    expect(parseStatusText('skipped', null)).toBe('Not indexed');
  });
});

describe('uses of names', () => {
  it('says how a name is used and how surely it was found', () => {
    expect(referenceKindLabel('call')).toBe('call');
    expect(referenceKindLabel('instantiate')).toBe('new');
    expect(referenceKindLabel('type_ref')).toBe('type');
    expect(resolutionLabel('import_resolved')).toBe('Found by following the imports');
    expect(resolutionLabel('name_match')).toMatch(/^Matched by name only/);
    expect(resolutionLabel('unresolved')).toBe('Not found in this repository');
  });
});

describe('labels', () => {
  it('names symbol kinds and chunk types', () => {
    expect(symbolKindLabel('type_alias')).toBe('type');
    expect(symbolKindLabel('module')).toBe('namespace');
    expect(chunkTypeLabel('module_preamble')).toBe('Imports and setup');
    expect(chunkTypeLabel('class_header')).toBe('Class header');
  });

  it('counts lines in words', () => {
    expect(lineCountText(0)).toBe('0 lines');
    expect(lineCountText(1)).toBe('1 line');
    expect(lineCountText(12345)).toBe(`${(12345).toLocaleString()} lines`);
  });
});

describe('ancestorDirectories', () => {
  it('lists the directories above a file, outermost first', () => {
    expect(ancestorDirectories('apps/api/src/app.ts')).toEqual([
      'apps',
      'apps/api',
      'apps/api/src',
    ]);
    expect(ancestorDirectories('README.md')).toEqual([]);
  });
});

describe('parseLineRange', () => {
  it('reads a range of lines, or one line, and nothing else', () => {
    expect(parseLineRange('12-30')).toEqual({ startLine: 12, endLine: 30 });
    expect(parseLineRange('7')).toEqual({ startLine: 7, endLine: 7 });
    for (const value of [null, '', '0', '30-12', '1-', 'a-b', '1-2-3', ' 4']) {
      expect(parseLineRange(value)).toBeNull();
    }
  });
});
