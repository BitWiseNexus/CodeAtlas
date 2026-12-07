import { ApiError } from '@google/genai';
import { describe, expect, it } from 'vitest';
import { classifyGeminiError } from './gemini.js';
import { AiProviderError } from './types.js';

function apiError(status: number, message = '{"error":{"message":"something"}}'): ApiError {
  return new ApiError({ status, message });
}

describe('classifyGeminiError', () => {
  it('tells the failures apart by HTTP status', () => {
    expect(classifyGeminiError(apiError(500)).kind).toBe('unavailable');
    expect(classifyGeminiError(apiError(503)).kind).toBe('unavailable');
    expect(classifyGeminiError(apiError(408)).kind).toBe('unavailable');
    expect(classifyGeminiError(apiError(401)).kind).toBe('denied');
    expect(classifyGeminiError(apiError(403)).kind).toBe('denied');
    expect(classifyGeminiError(apiError(404)).kind).toBe('model_not_found');
    expect(classifyGeminiError(apiError(400)).kind).toBe('invalid_request');
    expect(classifyGeminiError(apiError(429)).kind).toBe('rate_limited');
  });

  it('recognises a wrong key, which the service answers with 400', () => {
    const error = apiError(
      400,
      '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}',
    );
    expect(classifyGeminiError(error).kind).toBe('denied');
  });

  it('reads from a quota refusal whether it is the day and how long to wait', () => {
    const minute = classifyGeminiError(
      apiError(
        429,
        '{"error":{"status":"RESOURCE_EXHAUSTED","details":[{"quotaId":"EmbedContentRequestsPerMinutePerProjectPerModel-FreeTier"},{"retryDelay":"37s"}]}}',
      ),
    );
    expect(minute).toMatchObject({ kind: 'rate_limited', daily: false, retryAfterMs: 37_000 });

    const day = classifyGeminiError(
      apiError(
        429,
        '{"error":{"status":"RESOURCE_EXHAUSTED","details":[{"quotaId":"EmbedContentRequestsPerDayPerProjectPerModel-FreeTier"}]}}',
      ),
    );
    expect(day).toMatchObject({ kind: 'rate_limited', daily: true, retryAfterMs: null });
  });

  it('treats anything that is not an answer of the service as unreachable', () => {
    expect(classifyGeminiError(new TypeError('fetch failed')).kind).toBe('unavailable');
    expect(classifyGeminiError(new DOMException('aborted', 'AbortError')).kind).toBe('unavailable');
    expect(classifyGeminiError('boom').kind).toBe('unavailable');
  });

  it('keeps the status or the kind of what was thrown, for the log', () => {
    expect(classifyGeminiError(apiError(503)).origin).toEqual({ status: 503, name: 'ApiError' });
    expect(classifyGeminiError(new TypeError('fetch failed')).origin).toEqual({
      status: null,
      name: 'TypeError',
    });
    expect(classifyGeminiError('boom').origin).toEqual({ status: null, name: 'string' });
  });

  it('passes on nothing of what the service or the SDK said', () => {
    const secret = 'AIzaSyExampleKeyThatMustNotLeak0123456789';
    const failure = classifyGeminiError(apiError(400, `bad request for key ${secret}`));
    expect(failure.message).not.toContain(secret);
    expect(JSON.stringify(failure)).not.toContain(secret);
  });

  it('leaves a failure that is already classified as it is', () => {
    const blocked = new AiProviderError('blocked');
    expect(classifyGeminiError(blocked)).toBe(blocked);
  });
});
