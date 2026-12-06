import { createHash, type Hash } from 'node:crypto';

/**
 * Computes the SHA-1 that git gives a file's content (a "blob"): the hash of the header
 * `blob <byte length>\0` followed by the content. It equals what GitHub reports for the
 * file in its Git Trees API, which is what lets a later run detect changes by comparing
 * hashes instead of downloading content.
 *
 * The length has to be known before the first byte, so it is passed up front; tar entries
 * announce their size, which makes hashing a stream possible.
 */
export function createBlobHasher(byteLength: number): Hash {
  return createHash('sha1').update(`blob ${String(byteLength)}\0`);
}

/** The git blob SHA-1 of a complete piece of content. */
export function gitBlobSha(content: Uint8Array): string {
  return createBlobHasher(content.byteLength).update(content).digest('hex');
}
