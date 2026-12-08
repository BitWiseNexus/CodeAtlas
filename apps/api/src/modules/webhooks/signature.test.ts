import { describe, expect, it } from 'vitest';
import { isValidSignature, signatureFor } from './signature.js';

// The example in GitHub's "Validating webhook deliveries" documentation (checked 2026-12-08).
const GITHUB_SECRET = "It's a Secret to Everybody";
const GITHUB_PAYLOAD = Buffer.from('Hello, World!', 'utf8');
const GITHUB_SIGNATURE = 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17';

describe('webhook signatures', () => {
  it("matches GitHub's documented example", () => {
    expect(signatureFor(GITHUB_SECRET, GITHUB_PAYLOAD)).toBe(GITHUB_SIGNATURE);
    expect(isValidSignature(GITHUB_SECRET, GITHUB_PAYLOAD, GITHUB_SIGNATURE)).toBe(true);
  });

  it('refuses a missing header, another secret, or a body changed by one byte', () => {
    expect(isValidSignature(GITHUB_SECRET, GITHUB_PAYLOAD, undefined)).toBe(false);
    expect(isValidSignature('another secret', GITHUB_PAYLOAD, GITHUB_SIGNATURE)).toBe(false);
    expect(
      isValidSignature(GITHUB_SECRET, Buffer.from('Hello, World?', 'utf8'), GITHUB_SIGNATURE),
    ).toBe(false);
  });

  it('refuses headers of the wrong shape, including the legacy SHA-1 form', () => {
    const hex = GITHUB_SIGNATURE.slice('sha256='.length);
    for (const header of [
      '',
      hex,
      `sha1=${hex.slice(0, 40)}`,
      `SHA256=${hex}`,
      `sha256=${hex.toUpperCase()}`,
      `sha256=${hex}0`,
      `${GITHUB_SIGNATURE} `,
    ]) {
      expect(isValidSignature(GITHUB_SECRET, GITHUB_PAYLOAD, header)).toBe(false);
    }
  });
});
