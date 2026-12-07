import { createPrivateKey } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

/** True for the canonical base64 encoding of exactly 32 bytes (an AES-256 key). */
function isBase64Key(value: string): boolean {
  const bytes = Buffer.from(value, 'base64');
  return bytes.length === 32 && bytes.toString('base64') === value;
}

/**
 * True for a base64-encoded PEM file holding an RSA private key, which is how the GitHub
 * App's private key is supplied (a PEM file has line breaks, which `.env` files handle badly).
 */
function isBase64RsaPrivateKey(value: string): boolean {
  try {
    const pem = Buffer.from(value, 'base64').toString('utf8');
    return pem.includes('PRIVATE KEY') && createPrivateKey(pem).asymmetricKeyType === 'rsa';
  } catch {
    return false;
  }
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  WEB_ORIGIN: z.url({ protocol: /^https?$/ }),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  /** OAuth credentials of the GitHub App (its client ID is not the numeric app ID). */
  GITHUB_APP_CLIENT_ID: z.string().min(1),
  GITHUB_APP_CLIENT_SECRET: z.string().min(1),
  /** The last part of the app's public page address, github.com/apps/<slug>. */
  GITHUB_APP_SLUG: z
    .string()
    .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i, 'must be the app name as it appears in its URL'),
  /** The app's private key, used to sign requests made as the app itself. */
  GITHUB_APP_PRIVATE_KEY: z
    .string()
    .refine(
      isBase64RsaPrivateKey,
      'must be the GitHub App private key (.pem file) encoded as base64 (see README, "GitHub App setup")',
    ),
  /** Key that encrypts stored GitHub tokens. */
  TOKEN_ENCRYPTION_KEY: z
    .string()
    .refine(isBase64Key, 'must be 32 random bytes encoded as base64 (see .env.example)'),
  /** Files larger than this are listed but not indexed. */
  INDEX_MAX_FILE_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(10 * 1024 * 1024)
    .default(512 * 1024),
  /** A repository with more indexable files than this fails with `REPO_TOO_LARGE`. */
  INDEX_MAX_FILES: z.coerce.number().int().min(1).max(200_000).default(20_000),
  /** Upper bound on the unpacked size of a repository snapshot, in bytes. */
  INDEX_MAX_ARCHIVE_BYTES: z.coerce
    .number()
    .int()
    .min(1024 * 1024)
    .max(10 * 1024 * 1024 * 1024)
    .default(500 * 1024 * 1024),
  /** A repository that yields more chunks than this fails with `REPO_TOO_LARGE`. */
  INDEX_MAX_CHUNKS: z.coerce.number().int().min(1).max(5_000_000).default(200_000),
});

export type Env = z.infer<typeof envSchema>;

/** Thrown when the environment is missing or has malformed variables. */
export class EnvValidationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(
      [
        'Invalid environment configuration:',
        ...issues.map((issue) => `  - ${issue}`),
        'Copy .env.example to .env in the project root and fill in the missing values.',
      ].join('\n'),
    );
    this.name = 'EnvValidationError';
    this.issues = issues;
  }
}

/**
 * Validates a set of environment variables. Pure: reads nothing from the process,
 * so it can be tested with plain objects.
 *
 * Error messages name the variable and the problem but never echo the value,
 * because connection strings contain credentials.
 */
export function parseEnv(source: Record<string, string | undefined>): Env {
  // A line such as `LOG_LEVEL=` in .env yields an empty string; treat it as unset.
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ''));

  const result = envSchema.safeParse(cleaned);
  if (!result.success) {
    throw new EnvValidationError(
      result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    );
  }
  return result.data;
}

/** `.env` lives in the project root, four levels above this file in both `src` and `dist`. */
const ROOT_ENV_FILE = path.resolve(import.meta.dirname, '../../../../.env');

/**
 * Loads the root `.env` file if it exists (variables already set in the process win)
 * and returns the validated configuration.
 */
export function loadEnv(): Env {
  if (existsSync(ROOT_ENV_FILE)) {
    process.loadEnvFile(ROOT_ENV_FILE);
  }
  return parseEnv(process.env);
}
