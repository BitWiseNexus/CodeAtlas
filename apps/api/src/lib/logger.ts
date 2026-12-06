import { pino, type Logger } from 'pino';
import type { Env } from '../config/env.js';

export type { Logger };

/** Creates the process-wide logger. Pretty output in development, JSON elsewhere. */
export function createLogger(env: Pick<Env, 'NODE_ENV' | 'LOG_LEVEL'>, name: string): Logger {
  return pino({
    name,
    level: env.LOG_LEVEL,
    ...(env.NODE_ENV === 'development'
      ? { transport: { target: 'pino-pretty', options: { colorize: true } } }
      : {}),
  });
}
