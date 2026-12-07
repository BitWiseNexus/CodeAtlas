import { describe, expect, it } from 'vitest';
import { looksLikeSecret, REDACTED, redactSecrets } from './redact.js';

// Made-up values in the shapes real credentials have. None of them works anywhere.
const RANDOM = 'q7Zr2Lx9Vb4Tn8Kd3Wf6Hs1Pm5Jc0Ygu';

describe('redactSecrets', () => {
  it('leaves ordinary code alone', () => {
    const source = [
      "import { token } from './auth';",
      'const password = readPassword();',
      "const tokenType = 'bearer';",
      'const secretName = "database-password";',
      'headers.authorization = `Bearer ${token}`;',
      'const apiKey = process.env.API_KEY;',
      'if (user.password === input.password) {}',
      '',
    ].join('\n');

    expect(redactSecrets(source)).toEqual({ text: source, count: 0 });
  });

  it('replaces a private key block and keeps the number of lines', () => {
    const source = [
      'before',
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAabcdefghijklmnop',
      'qrstuvwxyz0123456789ABCDEFGHIJKL',
      '-----END RSA PRIVATE KEY-----',
      'after',
    ].join('\n');
    const { text, count } = redactSecrets(source);

    expect(count).toBe(1);
    expect(text.split('\n')).toEqual(['before', REDACTED, '', '', '', 'after']);
  });

  it.each([
    'OPENSSH PRIVATE KEY',
    'EC PRIVATE KEY',
    'PRIVATE KEY',
    'ENCRYPTED PRIVATE KEY',
    'PGP PRIVATE KEY BLOCK',
  ])('recognises a %s', (label) => {
    const { text, count } = redactSecrets(
      `-----BEGIN ${label}-----\nabc123\n-----END ${label}-----`,
    );

    expect(count).toBe(1);
    expect(text).toBe(`${REDACTED}\n\n`);
  });

  it('leaves public keys and certificates alone', () => {
    const source = '-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----';

    expect(redactSecrets(source).count).toBe(0);
  });

  it.each([
    ['an AWS access key ID', 'AKIAIOSFODNN7EXAMPLQ'],
    ['a temporary AWS access key ID', 'ASIAIOSFODNN7EXAMPLQ'],
    ['a GitHub personal access token', `ghp_${RANDOM}abcd`],
    ['a GitHub server-to-server token', `ghs_${RANDOM}abcd`],
    ['a GitHub user-to-server token', `ghu_${RANDOM}abcd`],
    ['a GitHub refresh token', `ghr_${RANDOM}abcd`],
    ['a fine-grained GitHub token', `github_pat_${RANDOM}_${RANDOM}`],
    ['a Google API key', `AIza${RANDOM}abc`],
    ['a Slack token', 'xoxb-123456789012-abcdefghijkl'],
    ['a Stripe live key', `sk_live_${RANDOM}`],
    ['an OpenAI-style key', `sk-proj-${RANDOM}`],
    ['an Anthropic-style key', `sk-ant-${RANDOM}`],
    ['an npm token', `npm_${RANDOM}abcd`],
    [
      'a JSON Web Token',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk',
    ],
  ])('replaces %s wherever it appears', (_name, secret) => {
    const { text, count } = redactSecrets(`call(${JSON.stringify(secret)}); // ${secret}`);

    expect(count).toBe(2);
    expect(text).toBe(`call("${REDACTED}"); // ${REDACTED}`);
  });

  it('replaces the password in a URL and nothing else of it', () => {
    const { text, count } = redactSecrets(
      'DATABASE_URL=postgres://app:s3cretPass@db.internal:5432/app\nurl = "https://example.test:8443/a@b"',
    );

    expect(count).toBe(1);
    expect(text).toBe(
      `DATABASE_URL=postgres://app:${REDACTED}@db.internal:5432/app\nurl = "https://example.test:8443/a@b"`,
    );
  });

  it('leaves a URL whose password is a placeholder', () => {
    const source =
      'postgres://user:${DB_PASSWORD}@localhost/app and redis://default:<password>@host';

    expect(redactSecrets(source).count).toBe(0);
  });

  it.each([
    `const password = "${RANDOM}";`,
    `apiKey: '${RANDOM}',`,
    `"client_secret": "${RANDOM}"`,
    `AUTH_TOKEN = \`${RANDOM}\``,
    `self.private_key = '${RANDOM}'`,
    `db.accessKey="${RANDOM}"`,
  ])('replaces a random-looking value assigned to a secret-like name: %s', (line) => {
    const { text, count } = redactSecrets(line);

    expect(count).toBe(1);
    expect(text).toBe(line.replace(RANDOM, REDACTED));
  });

  it('replaces unquoted values in configuration files', () => {
    const source = [
      `API_KEY=${RANDOM}`,
      `  password: ${RANDOM}`,
      `export SECRET_TOKEN=${RANDOM}`,
      'PORT=3000',
    ].join('\n');
    const { text, count } = redactSecrets(source);

    expect(count).toBe(3);
    expect(text).toBe(
      [
        `API_KEY=${REDACTED}`,
        `  password: ${REDACTED}`,
        `export SECRET_TOKEN=${REDACTED}`,
        'PORT=3000',
      ].join('\n'),
    );
  });

  it('does not take words, placeholders or references for secrets', () => {
    const source = [
      'password: "correct horse battery staple"',
      "const apiKey = 'your-api-key-goes-here-1234';",
      'token = "${GITHUB_TOKEN_FROM_ENV_1}"',
      'secret: "aaaaaaaaaaaaaaaaaaaaaaaa1"',
      'password_field_name = "new_password_confirmation"',
      'API_KEY=changeme1234567890abcdef',
      'const token = computeTokenFromRequest2(request);',
      `name = "${RANDOM}"`,
    ].join('\n');

    expect(redactSecrets(source)).toEqual({ text: source, count: 0 });
  });

  it('counts every replacement', () => {
    const source = `a = "ghp_${RANDOM}abcd"\nb = "ghp_${RANDOM}abcd"\npassword = "${RANDOM}"`;

    expect(redactSecrets(source).count).toBe(3);
  });

  it('handles a large input without stalling', () => {
    const source = `${'const value = compute(input) + other.value; // nothing secret here\n'.repeat(8000)}`;
    const started = Date.now();

    expect(redactSecrets(source).count).toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('looksLikeSecret', () => {
  it('wants letters and digits mixed, no spaces, and little repetition', () => {
    expect(looksLikeSecret(RANDOM)).toBe(true);
    expect(looksLikeSecret('0123456789012345678901')).toBe(false); // digits only
    expect(looksLikeSecret('abcdefghijklmnopqrstuv')).toBe(false); // letters only
    expect(looksLikeSecret('two words 12345678901')).toBe(false);
    expect(looksLikeSecret('abababababababababab12')).toBe(false); // too regular
    expect(looksLikeSecret('example-key-1234567890abcdef')).toBe(false);
  });
});
