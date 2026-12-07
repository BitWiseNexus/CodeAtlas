import { describe, expect, it } from 'vitest';
import {
  ancestorDirectories,
  chunkTypeLabel,
  lineCountText,
  parseStatusText,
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
