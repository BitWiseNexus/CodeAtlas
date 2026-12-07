import type { Env } from '../config/env.js';
import type { Db } from '../lib/db.js';
import type { Logger } from '../lib/logger.js';
import type { Redis } from '../lib/redis.js';
import { createAi, type Ai } from './client.js';
import { createGeminiProvider } from './gemini.js';
import { createAiLimiter } from './limiter.js';
import type { AiProvider, AiRole, RoleLimits } from './types.js';

export {
  EMBEDDING_DIMENSIONS,
  type Ai,
  type AiCallContext,
  type AiGenerateResult,
} from './client.js';
export {
  MAX_EMBEDDING_CHARACTERS,
  codeQueryText,
  documentText,
  estimateTokens,
} from './embeddingText.js';
export { AiCallError, AiQuotaError } from './types.js';

type AiEnv = Pick<
  Env,
  | 'GEMINI_API_KEY'
  | 'GEMINI_MODEL_FAST'
  | 'GEMINI_MODEL_QUALITY'
  | 'GEMINI_EMBEDDING_MODEL'
  | 'GEMINI_FAST_RPM'
  | 'GEMINI_FAST_TPM'
  | 'GEMINI_FAST_RPD'
  | 'GEMINI_QUALITY_RPM'
  | 'GEMINI_QUALITY_TPM'
  | 'GEMINI_QUALITY_RPD'
  | 'GEMINI_EMBED_RPM'
  | 'GEMINI_EMBED_TPM'
  | 'GEMINI_EMBED_RPD'
>;

export interface AiFromEnvDependencies {
  env: AiEnv;
  db: Db;
  redis: Redis;
  logger: Logger;
  /** Stands in for the AI service. Tests pass a fake; then no key is needed. */
  provider?: AiProvider;
  /** Pause before a call is tried again. Tests shorten it. */
  retryDelayMs?: number;
}

/**
 * The AI client as configured, or `null` when this server has no key: then nothing is
 * embedded and nothing is sent anywhere, and every feature has to do without.
 */
export function createAiFromEnv(deps: AiFromEnvDependencies): Ai | null {
  const { env, db, redis, logger } = deps;
  const provider =
    deps.provider ??
    (env.GEMINI_API_KEY === undefined ? null : createGeminiProvider(env.GEMINI_API_KEY));
  if (provider === null) {
    return null;
  }

  const limits: Record<AiRole, RoleLimits> = {
    fast: {
      requestsPerMinute: env.GEMINI_FAST_RPM,
      tokensPerMinute: env.GEMINI_FAST_TPM,
      requestsPerDay: env.GEMINI_FAST_RPD,
    },
    quality: {
      requestsPerMinute: env.GEMINI_QUALITY_RPM,
      tokensPerMinute: env.GEMINI_QUALITY_TPM,
      requestsPerDay: env.GEMINI_QUALITY_RPD,
    },
    embedding: {
      requestsPerMinute: env.GEMINI_EMBED_RPM,
      tokensPerMinute: env.GEMINI_EMBED_TPM,
      requestsPerDay: env.GEMINI_EMBED_RPD,
    },
  };

  return createAi({
    db,
    logger,
    provider,
    limiter: createAiLimiter({ redis, limits }),
    limits,
    ...(deps.retryDelayMs === undefined ? {} : { retryDelayMs: deps.retryDelayMs }),
    models: {
      fast: env.GEMINI_MODEL_FAST,
      quality: env.GEMINI_MODEL_QUALITY,
      embedding: env.GEMINI_EMBEDDING_MODEL,
    },
  });
}
