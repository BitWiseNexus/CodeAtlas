import type { AiRole } from '@codeatlas/shared';

export type { AiRole };

/**
 * Who is waiting for a call. Someone at the screen (`interactive`) may use the whole
 * quota; work in the background may use only the part that is not held back for them.
 */
export type AiPriority = 'interactive' | 'background';

/** What a call is for; recorded with its usage. */
export type AiFeature = 'embedding' | 'search' | 'check';

/** The requests and input tokens a role may use: per minute, and requests per day. */
export interface RoleLimits {
  requestsPerMinute: number;
  tokensPerMinute: number;
  requestsPerDay: number;
}

export interface EmbedRequest {
  model: string;
  /** Each text gets a vector of its own, in the same order. */
  texts: readonly string[];
  dimensions: number;
}

export interface EmbedResult {
  vectors: number[][];
  /** Input tokens as counted by the service, when it says. */
  inputTokens: number | null;
}

export interface EmbeddingProvider {
  embed(request: EmbedRequest): Promise<EmbedResult>;
}

export interface GenerateRequest {
  model: string;
  /** Rules for the model. Never holds repository content. */
  system?: string;
  prompt: string;
  temperature?: number;
  maxOutputTokens?: number;
}

export interface GenerateResult {
  text: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface LlmProvider {
  generate(request: GenerateRequest): Promise<GenerateResult>;
  /** Whether the service knows the model. Used once at startup. */
  hasModel(model: string): Promise<boolean>;
}

export type AiProvider = EmbeddingProvider & LlmProvider;

/**
 * How a call to the AI service failed, as far as the caller needs to tell apart:
 *
 * - `rate_limited`: the service's own quota said no (`daily` when it is the day's).
 * - `unavailable`: a server error, a timeout or no connection. Worth trying again.
 * - `invalid_request`: the service refused this input. Trying again cannot help.
 * - `denied`: the key was refused or may not use the model.
 * - `model_not_found`: the configured model ID does not exist (any more).
 * - `blocked`: the service returned no answer, for example because of a safety filter.
 */
export type AiProviderErrorKind =
  'rate_limited' | 'unavailable' | 'invalid_request' | 'denied' | 'model_not_found' | 'blocked';

/** What a provider throws. Its message never contains the request or the key. */
export class AiProviderError extends Error {
  readonly kind: AiProviderErrorKind;
  /** For `rate_limited`: whether the day's quota is used up, as far as can be told. */
  readonly daily: boolean;
  /** For `rate_limited`: how long the service asked to wait, if it said. */
  readonly retryAfterMs: number | null;

  constructor(
    kind: AiProviderErrorKind,
    options: { daily?: boolean; retryAfterMs?: number | null } = {},
  ) {
    super(`The AI service call failed (${kind})`);
    this.name = 'AiProviderError';
    this.kind = kind;
    this.daily = options.daily ?? false;
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

/** The quota is used up for now: CodeAtlas's own budget, or the service said so. */
export class AiQuotaError extends Error {
  /** `day` when nothing more is possible until the daily reset. */
  readonly scope: 'minute' | 'day';
  /** When trying again makes sense. */
  readonly retryAt: Date;
  /** What would still fit right now; a smaller request than the refused one may pass. */
  readonly remaining: { requests: number; tokens: number };

  constructor(
    scope: 'minute' | 'day',
    retryAt: Date,
    remaining: { requests: number; tokens: number } = { requests: 0, tokens: 0 },
  ) {
    super(`The AI quota is used up for this ${scope}`);
    this.name = 'AiQuotaError';
    this.scope = scope;
    this.retryAt = retryAt;
    this.remaining = remaining;
  }
}

/** The AI service could not do what was asked, for a reason other than quota. */
export class AiCallError extends Error {
  readonly kind: Exclude<AiProviderErrorKind, 'rate_limited'>;

  constructor(kind: Exclude<AiProviderErrorKind, 'rate_limited'>) {
    super(`The AI service call failed (${kind})`);
    this.name = 'AiCallError';
    this.kind = kind;
  }
}
