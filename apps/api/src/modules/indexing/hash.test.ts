import { describe, expect, it } from 'vitest';
import { createBlobHasher, gitBlobSha } from './hash.js';

// Expected values produced by git itself: `printf '<content>' | git hash-object --stdin`.
describe('gitBlobSha', () => {
  it.each([
    ['', 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'],
    ['hello world\n', '3b18e512dba79e4c8300dd08aeb37f8e728b8dad'],
    ['hello\n', 'ce013625030ba8dba906f756967f9e9ca394464a'],
    ['what is up, doc?', 'bd9dbf5aae1a3862dd1526723246b20206e5fc37'],
  ])('gives %j the hash git gives it', (content, expected) => {
    expect(gitBlobSha(Buffer.from(content, 'utf8'))).toBe(expected);
  });

  it('counts bytes, not characters, in the header', () => {
    // One character, three bytes.
    const content = Buffer.from('€', 'utf8');
    expect(content.byteLength).toBe(3);
    expect(gitBlobSha(content)).toBe('eca7d6d81cace4d7fdc1808a5d7619cfe98a6bde');
  });
});

describe('createBlobHasher', () => {
  it('gives the same hash when the content arrives in pieces', () => {
    const content = Buffer.from('hello world\n', 'utf8');
    const hasher = createBlobHasher(content.byteLength);
    hasher.update(content.subarray(0, 5));
    hasher.update(content.subarray(5));
    expect(hasher.digest('hex')).toBe('3b18e512dba79e4c8300dd08aeb37f8e728b8dad');
  });
});
