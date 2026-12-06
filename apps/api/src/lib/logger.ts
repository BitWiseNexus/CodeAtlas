import { pino, type DestinationStream, type Logger } from 'pino';
import type { Env } from '../config/env.js';

export type { Logger };

const SENSITIVE_KEYS = [
  'authorization',
  'cookie',
  'set-cookie',
  'x-goog-api-key',
  'x-hub-signature-256',
  'password',
  'secret',
  'token',
  'accessToken',
  'refreshToken',
  'apiKey',
  'privateKey',
  'clientSecret',
  'connectionString',
  'databaseUrl',
  'redisUrl',
];

/**
 * Paths removed from every log line. Pino matches exact paths, so each sensitive key is
 * listed at the top level, one level down (`headers.cookie`) and two levels down
 * (`req.headers.cookie`). This is a safety net: code should not log these values at all.
 */
export const REDACTED_PATHS: readonly string[] = SENSITIVE_KEYS.flatMap((key) => {
  const segment = /^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `["${key}"]`;
  const topLevel = segment.startsWith('.') ? key : segment;
  return [topLevel, `*${segment}`, `*.*${segment}`];
});

/**
 * Creates the process-wide logger. Pretty output in development, JSON elsewhere.
 * `destination` is only passed by tests that need to inspect the output.
 */
export function createLogger(
  env: Pick<Env, 'NODE_ENV' | 'LOG_LEVEL'>,
  name: string,
  destination?: DestinationStream,
): Logger {
  const options = {
    name,
    level: env.LOG_LEVEL,
    redact: { paths: [...REDACTED_PATHS], censor: '[REDACTED]' },
  };

  if (destination) {
    return pino(options, destination);
  }

  return pino({
    ...options,
    ...(env.NODE_ENV === 'development'
      ? { transport: { target: 'pino-pretty', options: { colorize: true } } }
      : {}),
  });
}
