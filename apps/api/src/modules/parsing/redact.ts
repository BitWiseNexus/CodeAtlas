/** What a secret is replaced with. Line breaks inside a match are kept, so line numbers hold. */
export const REDACTED = '[REDACTED]';

export interface Redaction {
  text: string;
  /** How many secrets were replaced. A number only: what they were is never recorded. */
  count: number;
}

/** PEM private keys, whatever the algorithm. */
const PRIVATE_KEY_BLOCK =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g;

/** Credentials whose format gives them away on their own. */
const TOKEN_PATTERNS: readonly RegExp[] = [
  // AWS access key IDs
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  // GitHub tokens: personal, OAuth, user-to-server, server-to-server, refresh, fine-grained
  /\bgh[pousr]_[A-Za-z0-9]{36,255}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g,
  // Google API keys
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  // Slack tokens
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  // Stripe live keys
  /\b[sr]k_live_[0-9A-Za-z]{16,}\b/g,
  // OpenAI- and Anthropic-style keys
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g,
  // npm tokens
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  // JSON Web Tokens
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
];

/** `scheme://user:password@host`: only the password is replaced. */
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@'"`]+:)([^\s@/'"`]+)(@)/gi;

const SECRET_NAME =
  '[A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|token|credential)[A-Za-z0-9_-]*';

/** `name = "value"`, `name: 'value'`, `"name": "value"` with a secret-like name. */
const QUOTED_ASSIGNMENT = new RegExp(
  `(\\b${SECRET_NAME}["']?\\s*[:=]\\s*)(["'\`])([^"'\`\\r\\n]{16,})\\2`,
  'gi',
);

/** `NAME=value` and `name: value` on a line of their own, as in configuration files. */
const BARE_ASSIGNMENT = new RegExp(
  `^([ \\t]*(?:export[ \\t]+)?${SECRET_NAME}[ \\t]*[:=][ \\t]*)([A-Za-z0-9+/=_-]{20,})([ \\t]*)$`,
  'gim',
);

const PLACEHOLDER =
  /example|changeme|change[_-]me|placeholder|your[_-]|dummy|xxxx|\*\*\*\*|<|\$\{|\{\{/i;

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const character of value) {
    counts.set(character, (counts.get(character) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const share = count / value.length;
    entropy -= share * Math.log2(share);
  }
  return entropy;
}

/**
 * Whether a value assigned to a secret-like name looks like a real credential rather
 * than a word, a placeholder or a reference: no spaces, letters and digits mixed, and
 * close to random.
 */
export function looksLikeSecret(value: string): boolean {
  return (
    !/\s/.test(value) &&
    /[A-Za-z]/.test(value) &&
    /[0-9]/.test(value) &&
    !PLACEHOLDER.test(value) &&
    shannonEntropy(value) >= 3.5
  );
}

/** Keeps the line breaks of what is replaced, so every later line keeps its number. */
function replacement(match: string): string {
  return REDACTED + '\n'.repeat(match.split('\n').length - 1);
}

/**
 * Replaces what looks like a credential before anything is stored: private key blocks,
 * tokens in well-known formats, passwords inside URLs, and random-looking values assigned
 * to names such as `password` or `api_key`.
 *
 * Best effort by design. It will miss secrets it has no pattern for and will now and then
 * replace something harmless; it exists so that the obvious cases never reach the
 * database or an AI service.
 */
export function redactSecrets(text: string): Redaction {
  let count = 0;
  let result = text.replace(PRIVATE_KEY_BLOCK, (match) => {
    count += 1;
    return replacement(match);
  });

  for (const pattern of TOKEN_PATTERNS) {
    result = result.replace(pattern, () => {
      count += 1;
      return REDACTED;
    });
  }

  result = result.replace(
    URL_PASSWORD,
    (match: string, before: string, password: string, after: string) => {
      if (password === REDACTED || PLACEHOLDER.test(password)) {
        return match;
      }
      count += 1;
      return `${before}${REDACTED}${after}`;
    },
  );

  result = result.replace(
    QUOTED_ASSIGNMENT,
    (match: string, before: string, quote: string, value: string) => {
      if (!looksLikeSecret(value)) {
        return match;
      }
      count += 1;
      return `${before}${quote}${REDACTED}${quote}`;
    },
  );

  result = result.replace(
    BARE_ASSIGNMENT,
    (match: string, before: string, value: string, after: string) => {
      if (!looksLikeSecret(value)) {
        return match;
      }
      count += 1;
      return `${before}${REDACTED}${after}`;
    },
  );

  return { text: result, count };
}
