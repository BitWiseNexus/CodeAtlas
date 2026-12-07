import { describe, expect, it } from 'vitest';
import { extractIdentifiers } from './identifiers.js';

describe('extractIdentifiers', () => {
  it('picks the words of a question that look like names from code', () => {
    expect(extractIdentifiers('where is refreshToken called')).toEqual(['refreshToken']);
    expect(extractIdentifiers('what sets user_id on the session')).toEqual(['user_id']);
    expect(extractIdentifiers('MAX_SIZE and HTTP and A')).toEqual(['MAX_SIZE', 'HTTP']);
  });

  it('finds nothing in plain words', () => {
    expect(extractIdentifiers('how does login work')).toEqual([]);
    expect(extractIdentifiers('the API')).toEqual([]);
    expect(extractIdentifiers('')).toEqual([]);
    expect(extractIdentifiers('?? !!')).toEqual([]);
  });

  it('takes a query of a single word as a name', () => {
    expect(extractIdentifiers('login')).toEqual(['login']);
    expect(extractIdentifiers('  login ')).toEqual(['login']);
    expect(extractIdentifiers('x')).toEqual([]);
  });

  it('takes whatever is in backticks or double quotes', () => {
    expect(extractIdentifiers('find `parse` and "render tree" please')).toEqual([
      'parse',
      'render',
      'tree',
    ]);
  });

  it('adds the last part of a dotted name, after the names as written', () => {
    expect(extractIdentifiers('AuthService.login')).toEqual(['AuthService.login', 'login']);
    expect(extractIdentifiers('does $scope.apply call parseTree')).toEqual([
      '$scope.apply',
      'parseTree',
      'apply',
    ]);
    // A last part of one letter says nothing.
    expect(extractIdentifiers('a.b.c')).toEqual(['a.b.c']);
  });

  it('names nothing twice', () => {
    expect(extractIdentifiers('refreshToken or `refreshToken`')).toEqual(['refreshToken']);
  });

  it('stops at eight names and skips absurdly long ones', () => {
    expect(extractIdentifiers('aB bC cD dE eF fG gH hI iJ jK')).toEqual([
      'aB',
      'bC',
      'cD',
      'dE',
      'eF',
      'fG',
      'gH',
      'hI',
    ]);
    expect(extractIdentifiers(`${'a'.repeat(60)}_${'b'.repeat(60)} shortName`)).toEqual([
      'shortName',
    ]);
  });
});
