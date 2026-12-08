import { ApiError, GoogleGenAI, type GenerateContentResponse } from '@google/genai';
import { AiProviderError, type AiProvider } from './types.js';

/** How long one call may take before it counts as unreachable. */
const EMBED_TIMEOUT_MS = 60_000;
const GENERATE_TIMEOUT_MS = 120_000;
const MODEL_LOOKUP_TIMEOUT_MS = 15_000;

/**
 * The SDK retries by itself unless told otherwise, also when the quota is used up.
 * Retrying is decided in `client.ts`, where the budget is kept.
 */
const NO_RETRIES = { attempts: 1 } as const;

/**
 * Turns whatever the SDK threw into one of the failures callers tell apart. Only the
 * HTTP status and a few fixed words of the service's answer are looked at; nothing of it
 * is passed on, so neither the request nor the key can end up in a log.
 */
export function classifyGeminiError(error: unknown): AiProviderError {
  if (error instanceof AiProviderError) {
    return error;
  }
  if (!(error instanceof ApiError)) {
    // A timeout, an aborted request or no connection at all.
    return new AiProviderError('unavailable', {
      origin: { status: null, name: error instanceof Error ? error.name : typeof error },
    });
  }
  const message = error.message;
  const origin = { status: error.status, name: 'ApiError' };
  if (error.status === 429) {
    const delay = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(message);
    return new AiProviderError('rate_limited', {
      daily: /per\s?day/i.test(message),
      retryAfterMs: delay?.[1] === undefined ? null : Math.ceil(Number(delay[1]) * 1000),
      origin,
    });
  }
  if (error.status === 401 || error.status === 403) {
    return new AiProviderError('denied', { origin });
  }
  if (error.status === 404) {
    return new AiProviderError('model_not_found', { origin });
  }
  if (error.status === 400) {
    // The service answers a wrong key with 400, not 401.
    return new AiProviderError(
      /API_KEY_INVALID|API key not valid/i.test(message) ? 'denied' : 'invalid_request',
      { origin },
    );
  }
  if (error.status === 408 || error.status >= 500) {
    return new AiProviderError('unavailable', { origin });
  }
  return new AiProviderError('invalid_request', { origin });
}

/**
 * The Gemini Developer API behind the provider interfaces. This file and nothing else
 * imports the SDK, and it is the only code that ever holds the key.
 */
export function createGeminiProvider(apiKey: string): AiProvider {
  const client = new GoogleGenAI({ apiKey });

  return {
    async embed({ model, texts, dimensions }) {
      try {
        const response = await client.models.embedContent({
          model,
          // One content object per text. A plain list of strings would be read as the
          // parts of a single content and come back as one merged vector.
          contents: texts.map((text) => ({ role: 'user', parts: [{ text }] })),
          config: {
            outputDimensionality: dimensions,
            httpOptions: { timeout: EMBED_TIMEOUT_MS, retryOptions: NO_RETRIES },
          },
        });
        return {
          vectors: (response.embeddings ?? []).map((embedding) => embedding.values ?? []),
          inputTokens: response.usageMetadata?.promptTokenCount ?? null,
        };
      } catch (error) {
        throw classifyGeminiError(error);
      }
    },

    async generate({ model, system, prompt, temperature, maxOutputTokens, responseJsonSchema }) {
      try {
        const response = await client.models.generateContent({
          model,
          contents: prompt,
          config: {
            ...(system === undefined ? {} : { systemInstruction: system }),
            ...(temperature === undefined ? {} : { temperature }),
            ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
            ...(responseJsonSchema === undefined
              ? {}
              : { responseMimeType: 'application/json', responseJsonSchema }),
            httpOptions: { timeout: GENERATE_TIMEOUT_MS, retryOptions: NO_RETRIES },
          },
        });
        const text = response.text;
        if (text === undefined || text === '') {
          throw new AiProviderError('blocked');
        }
        return {
          text,
          inputTokens: response.usageMetadata?.promptTokenCount ?? null,
          outputTokens: response.usageMetadata?.candidatesTokenCount ?? null,
        };
      } catch (error) {
        throw classifyGeminiError(error);
      }
    },

    async *stream({ model, system, prompt, temperature, maxOutputTokens, signal }) {
      let pieces: AsyncGenerator<GenerateContentResponse>;
      try {
        pieces = await client.models.generateContentStream({
          model,
          contents: prompt,
          config: {
            ...(system === undefined ? {} : { systemInstruction: system }),
            ...(temperature === undefined ? {} : { temperature }),
            ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
            ...(signal === undefined ? {} : { abortSignal: signal }),
            // The SDK keeps this deadline armed while the answer is read: it bounds the
            // whole answer, not only the wait for its first piece.
            httpOptions: { timeout: GENERATE_TIMEOUT_MS, retryOptions: NO_RETRIES },
          },
        });
      } catch (error) {
        throw signal?.aborted === true
          ? new AiProviderError('aborted')
          : classifyGeminiError(error);
      }
      try {
        for await (const piece of pieces) {
          yield {
            text: piece.text ?? '',
            inputTokens: piece.usageMetadata?.promptTokenCount ?? null,
            outputTokens: piece.usageMetadata?.candidatesTokenCount ?? null,
          };
        }
      } catch (error) {
        throw signal?.aborted === true
          ? new AiProviderError('aborted')
          : classifyGeminiError(error);
      }
    },

    async hasModel(model) {
      try {
        await client.models.get({
          model,
          config: { httpOptions: { timeout: MODEL_LOOKUP_TIMEOUT_MS, retryOptions: NO_RETRIES } },
        });
        return true;
      } catch (error) {
        const failure = classifyGeminiError(error);
        if (failure.kind === 'model_not_found') {
          return false;
        }
        throw failure;
      }
    },
  };
}
