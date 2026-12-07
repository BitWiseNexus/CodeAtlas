import type { AiUsage } from '@codeatlas/shared';
import type { Db } from '../lib/db.js';
import type { Logger } from '../lib/logger.js';
import { estimateTokens } from './embeddingText.js';
import type { AiLimiter } from './limiter.js';
import {
  AiCallError,
  AiProviderError,
  AiQuotaError,
  type AiFeature,
  type AiPriority,
  type AiProvider,
  type AiRole,
  type RoleLimits,
} from './types.js';

/**
 * Size of every stored vector. Fixed: the database column is `vector(768)`, so another
 * size would need a migration, not a setting.
 */
export const EMBEDDING_DIMENSIONS = 768;

/** Tries after the first one when the service is unreachable or answers with a server error. */
const RETRIES = 3;
const RETRY_DELAY_MS = 500;

/** The environment variable that names the model of each role, for messages. */
const MODEL_VARIABLES: Readonly<Record<AiRole, string>> = {
  fast: 'GEMINI_MODEL_FAST',
  quality: 'GEMINI_MODEL_QUALITY',
  embedding: 'GEMINI_EMBEDDING_MODEL',
};

/** Who a call is made for. Recorded with its usage; never sent to the AI service. */
export interface AiCallContext {
  feature: AiFeature;
  priority: AiPriority;
  userId?: string | null;
  repositoryId?: string | null;
}

export interface AiGenerateRequest {
  role: 'fast' | 'quality';
  system?: string;
  prompt: string;
  temperature?: number;
  maxOutputTokens?: number;
}

export interface AiGenerateResult {
  text: string;
  /** The role and model that answered; not the requested ones after a downgrade. */
  role: 'fast' | 'quality';
  model: string;
  /** True when the quality model's day was used up and the fast model answered instead. */
  downgraded: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
}

/**
 * The one way the application talks to the AI service. Every call is counted against the
 * shared budget first, retried when the service is briefly unreachable, and recorded.
 *
 * Calls reject with `AiQuotaError` when the budget (or the service's own quota) is used
 * up, and with `AiCallError` for every other failure. A call that is refused for quota is
 * never waited for here: the caller knows whether someone is waiting.
 */
export interface Ai {
  /** What the stored vectors are made with. */
  readonly embedding: { readonly model: string; readonly dimensions: number };
  /** The limits one embedding call of this priority has to fit into. */
  embeddingCapacity(priority: AiPriority): RoleLimits;
  /** One vector per text, in order. Texts are sent as given: see `embeddingText.ts`. */
  embed(texts: readonly string[], context: AiCallContext): Promise<number[][]>;
  /**
   * A text answer. When the `quality` role has no requests left today, the `fast` role
   * answers instead and the result says so.
   */
  generate(request: AiGenerateRequest, context: AiCallContext): Promise<AiGenerateResult>;
  /** Today's use of each role, with the limits. */
  usage(): Promise<AiUsage>;
  /** Asks the service whether the configured models exist, and logs what is wrong. */
  checkModels(): Promise<void>;
}

export interface AiDependencies {
  db: Db;
  logger: Logger;
  limiter: AiLimiter;
  provider: AiProvider;
  models: Readonly<Record<AiRole, string>>;
  limits: Readonly<Record<AiRole, RoleLimits>>;
  /** Pause before the first retry; it doubles each time. Tests shorten it. */
  retryDelayMs?: number;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function createAi(deps: AiDependencies): Ai {
  const { db, logger, limiter, provider, models, limits } = deps;
  const retryDelayMs = deps.retryDelayMs ?? RETRY_DELAY_MS;

  /** Accounting is best effort: a call that worked is not failed because its row was not written. */
  async function record(
    context: AiCallContext,
    model: string,
    outcome: { inputTokens: number; outputTokens: number; errorCode: string | null },
  ): Promise<void> {
    try {
      await db.aiUsage.create({
        data: {
          userId: context.userId ?? null,
          repositoryId: context.repositoryId ?? null,
          feature: context.feature,
          model,
          inputTokens: outcome.inputTokens,
          outputTokens: outcome.outputTokens,
          success: outcome.errorCode === null,
          errorCode: outcome.errorCode,
        },
      });
    } catch (error) {
      logger.warn(
        { reason: error instanceof Error ? error.name : 'unknown' },
        'could not record AI usage',
      );
    }
  }

  /**
   * One counted call: reserves the budget, calls the service (again after a pause while
   * it is unreachable), and turns its failures into the two errors callers handle.
   */
  async function call<T extends { inputTokens: number | null }>(
    role: AiRole,
    cost: { requests: number; tokens: number },
    context: AiCallContext,
    send: (model: string) => Promise<T>,
    outputTokens: (result: T) => number,
  ): Promise<T> {
    const model = models[role];
    const reserved = await limiter.acquire(role, cost, context.priority);
    if (!reserved.allowed) {
      throw new AiQuotaError(reserved.scope, reserved.retryAt, reserved.remaining);
    }

    let failure: AiProviderError | null = null;
    for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
      if (attempt > 0) {
        await sleep(retryDelayMs * 2 ** (attempt - 1) * (1 + Math.random() / 2));
      }
      try {
        const result = await send(model);
        if (result.inputTokens !== null) {
          await limiter.adjust(role, result.inputTokens - cost.tokens).catch(() => undefined);
        }
        await record(context, model, {
          inputTokens: result.inputTokens ?? cost.tokens,
          outputTokens: outputTokens(result),
          errorCode: null,
        });
        return result;
      } catch (error) {
        failure = error instanceof AiProviderError ? error : new AiProviderError('unavailable');
        if (!(error instanceof AiProviderError)) {
          // Not something the provider is meant to throw: a bug worth seeing.
          logger.error({ err: error, role }, 'AI provider failed unexpectedly');
        }
        if (failure.kind !== 'unavailable') {
          break;
        }
      }
    }

    const kind = failure?.kind ?? 'unavailable';
    await record(context, model, { inputTokens: 0, outputTokens: 0, errorCode: kind });
    if (failure?.kind === 'rate_limited') {
      // The service's count and ours disagree. Keep everyone away until it can work again.
      const scope = failure.daily ? 'day' : 'minute';
      const until = await limiter.block(role, scope, failure.retryAfterMs);
      logger.warn(
        { role, variable: MODEL_VARIABLES[role], scope, until: until.toISOString() },
        'the AI service refused a call for quota; the configured limits may be too high',
      );
      throw new AiQuotaError(scope, until);
    }
    logger.warn({ role, feature: context.feature, kind }, 'AI call failed');
    throw new AiCallError(kind === 'rate_limited' ? 'unavailable' : kind);
  }

  async function generateWith(
    role: 'fast' | 'quality',
    request: AiGenerateRequest,
    context: AiCallContext,
    downgraded: boolean,
  ): Promise<AiGenerateResult> {
    const tokens = estimateTokens(`${request.system ?? ''}${request.prompt}`);
    const result = await call(
      role,
      { requests: 1, tokens },
      context,
      (model) =>
        provider.generate({
          model,
          prompt: request.prompt,
          ...(request.system === undefined ? {} : { system: request.system }),
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          ...(request.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: request.maxOutputTokens }),
        }),
      (answer) => answer.outputTokens ?? 0,
    );
    return {
      text: result.text,
      role,
      model: models[role],
      downgraded,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
    };
  }

  return {
    embedding: { model: models.embedding, dimensions: EMBEDDING_DIMENSIONS },

    embeddingCapacity: (priority) => limiter.capacity('embedding', priority),

    async embed(texts, context) {
      if (texts.length === 0) {
        return [];
      }
      const tokens = texts.reduce((sum, text) => sum + estimateTokens(text), 0);
      // Every text is counted as a request of its own, which is how the service is
      // understood to count a batch. If it counts less, the budget is merely cautious.
      const result = await call(
        'embedding',
        { requests: texts.length, tokens },
        context,
        async (model) => {
          const answer = await provider.embed({
            model,
            texts,
            dimensions: EMBEDDING_DIMENSIONS,
          });
          const wellFormed =
            answer.vectors.length === texts.length &&
            answer.vectors.every(
              (vector) =>
                vector.length === EMBEDDING_DIMENSIONS &&
                vector.every((value) => Number.isFinite(value)),
            );
          if (!wellFormed) {
            logger.warn(
              { asked: texts.length, received: answer.vectors.length },
              'the embedding answer did not match the request',
            );
            throw new AiProviderError('invalid_request');
          }
          return answer;
        },
        () => 0,
      );
      return result.vectors;
    },

    async generate(request, context) {
      try {
        return await generateWith(request.role, request, context, false);
      } catch (error) {
        if (request.role === 'quality' && error instanceof AiQuotaError && error.scope === 'day') {
          logger.warn('the quality model has no requests left today; the fast model answers');
          return generateWith('fast', request, context, true);
        }
        throw error;
      }
    },

    async usage() {
      const roles = ['fast', 'quality', 'embedding'] as const;
      const snapshots = await Promise.all(roles.map((role) => limiter.snapshot(role)));
      return {
        configured: true,
        resetsAt: limiter.resetsAt().toISOString(),
        roles: roles.map((role, index) => ({
          role,
          model: models[role],
          requestsToday: snapshots[index]?.requestsToday ?? 0,
          tokensToday: snapshots[index]?.tokensToday ?? 0,
          limits: limits[role],
          blockedUntil: snapshots[index]?.blockedUntil?.toISOString() ?? null,
        })),
      };
    },

    async checkModels() {
      for (const role of ['fast', 'quality', 'embedding'] as const) {
        const variable = MODEL_VARIABLES[role];
        try {
          if (!(await provider.hasModel(models[role]))) {
            logger.error(
              { role, variable, model: models[role] },
              `The AI service does not know the model named in ${variable}. Nothing is substituted: set it to a current model ID.`,
            );
          }
        } catch (error) {
          if (error instanceof AiProviderError && error.kind === 'denied') {
            logger.error('The AI service refused GEMINI_API_KEY. Check the key in .env.');
          } else {
            logger.warn({ role }, 'could not check the configured AI models');
          }
          return;
        }
      }
    },
  };
}
