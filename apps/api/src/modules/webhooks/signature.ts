import { createHmac, timingSafeEqual } from 'node:crypto';

const PREFIX = 'sha256=';
/** `sha256=` followed by the 64 hex digits of an HMAC-SHA256. */
const SIGNATURE_PATTERN = /^sha256=[0-9a-f]{64}$/;

/** Whether the header could be a signature at all; checked before the body is read. */
export function hasSignatureShape(header: string | undefined): header is string {
  return header !== undefined && SIGNATURE_PATTERN.test(header);
}

/** The `X-Hub-Signature-256` value GitHub sends for this body under this secret. */
export function signatureFor(secret: string, body: Uint8Array): string {
  return PREFIX + createHmac('sha256', secret).update(body).digest('hex');
}

/**
 * Whether `header` is GitHub's signature of exactly these bytes under the secret. The
 * comparison takes the same time wherever the first difference is; a header of the wrong
 * shape is refused before any comparison. The legacy SHA-1 header is never accepted.
 */
export function isValidSignature(
  secret: string,
  body: Uint8Array,
  header: string | undefined,
): boolean {
  if (!hasSignatureShape(header)) {
    return false;
  }
  const expected = Buffer.from(signatureFor(secret, body), 'utf8');
  const received = Buffer.from(header, 'utf8');
  return expected.length === received.length && timingSafeEqual(expected, received);
}
