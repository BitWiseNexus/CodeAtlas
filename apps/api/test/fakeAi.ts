import { EMBEDDING_DIMENSIONS } from '../src/ai/index.js';
import {
  AiProviderError,
  type AiProvider,
  type AiProviderErrorKind,
  type EmbedRequest,
  type GenerateRequest,
  type StreamPart,
  type StreamRequest,
} from '../src/ai/types.js';

/** FNV-1a: a small, stable hash that puts a word into one of the vector's dimensions. */
function hash(word: string): number {
  let value = 0x811c9dc5;
  for (let index = 0; index < word.length; index += 1) {
    value ^= word.charCodeAt(index);
    value = Math.imul(value, 0x01000193);
  }
  return value >>> 0;
}

/** The words of a text, with camelCase and snake_case names also split into their parts. */
function words(text: string): string[] {
  const found: string[] = [];
  for (const word of text.split(/[^A-Za-z0-9]+/)) {
    if (word === '') {
      continue;
    }
    found.push(word.toLowerCase());
    const parts = word.split(/(?<=[a-z0-9])(?=[A-Z])/);
    if (parts.length > 1) {
      found.push(...parts.map((part) => part.toLowerCase()));
    }
  }
  return found;
}

/**
 * A vector that depends only on the words of the text: texts that share words are near
 * each other, and the same text always gives the same vector. Unit length, like the real
 * model's. The words of the prefixes are left out so that they do not make every document
 * look like every other.
 */
export function fakeEmbedding(text: string, dimensions = EMBEDDING_DIMENSIONS): number[] {
  const body = text.replace(/^title: .*? \| text:/s, ' ').replace(/^task: .*? \| query:/s, ' ');
  const vector = new Array<number>(dimensions).fill(0);
  for (const word of words(body)) {
    const index = hash(word) % dimensions;
    vector[index] = (vector[index] ?? 0) + 1;
  }
  const length = Math.hypot(...vector);
  if (length === 0) {
    vector[0] = 1;
    return vector;
  }
  return vector.map((value) => value / length);
}

export interface FakeAiProvider extends AiProvider {
  /** Every embedding request received, oldest first, failed ones included. */
  readonly embedCalls: EmbedRequest[];
  readonly generateCalls: GenerateRequest[];
  /** Every text that was embedded successfully. */
  embeddedTexts(): string[];
  /**
   * Makes the next calls fail, one failure per call, in the order given. `times` repeats
   * a failure; `Infinity` makes it permanent until `reset`.
   */
  fail(
    kind: AiProviderErrorKind,
    options?: { times?: number; daily?: boolean; retryAfterMs?: number },
  ): void;
  /** Fails any embedding request that contains a text for which this returns true. */
  refuseTexts(predicate: ((text: string) => boolean) | null): void;
  /** Fails any embedding request that carries more than one text. */
  refuseBatches(refuse: boolean): void;
  /** Model IDs `hasModel` denies. */
  missingModels: Set<string>;
  /** What `generate` answers. */
  answer: string;
  /** Answers `generate` gives first, one per call, before it falls back to `answer`. */
  answers: string[];
  /** Every streaming request received, oldest first, without its signal. */
  readonly streamCalls: Omit<StreamRequest, 'signal'>[];
  /** The pieces `stream` answers with, in order. */
  streamParts: string[];
  /** Makes a stream fail as unreachable after this many pieces. */
  streamFailAfter: number | null;
  /** Streams that ended because their signal was aborted. */
  abortedStreams: number;
  /**
   * Makes the next stream stop after its first piece until `release` is called or the
   * call is aborted. `reached` resolves when it has stopped there.
   */
  pauseNextStream(): { reached: Promise<void>; release: () => void };
  reset(): void;
}

/** Stands in for the AI service. Nothing leaves the process. */
export function createFakeAiProvider(): FakeAiProvider {
  let failures: AiProviderError[] = [];
  let permanent: AiProviderError | null = null;
  let refused: ((text: string) => boolean) | null = null;
  let noBatches = false;
  const succeeded: string[] = [];
  let pause: { reached: () => void; released: Promise<void> } | null = null;

  const takeFailure = (): AiProviderError | null => permanent ?? failures.shift() ?? null;

  const provider: FakeAiProvider = {
    embedCalls: [],
    generateCalls: [],
    missingModels: new Set(),
    answer: 'OK',
    answers: [],
    streamCalls: [],
    streamParts: ['OK'],
    streamFailAfter: null,
    abortedStreams: 0,

    embeddedTexts: () => [...succeeded],

    pauseNextStream() {
      let reached: () => void = () => undefined;
      let release: () => void = () => undefined;
      const reachedPromise = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      pause = { reached, released };
      return { reached: reachedPromise, release };
    },

    fail(kind, options = {}) {
      const error = () =>
        new AiProviderError(kind, {
          daily: options.daily ?? false,
          retryAfterMs: options.retryAfterMs ?? null,
        });
      if (options.times === Infinity) {
        permanent = error();
        return;
      }
      for (let count = 0; count < (options.times ?? 1); count += 1) {
        failures.push(error());
      }
    },

    refuseTexts(predicate) {
      refused = predicate;
    },

    refuseBatches(refuse) {
      noBatches = refuse;
    },

    reset() {
      failures = [];
      permanent = null;
      refused = null;
      noBatches = false;
      succeeded.length = 0;
      provider.embedCalls.length = 0;
      provider.generateCalls.length = 0;
      provider.missingModels.clear();
      provider.answer = 'OK';
      provider.answers = [];
      provider.streamCalls.length = 0;
      provider.streamParts = ['OK'];
      provider.streamFailAfter = null;
      provider.abortedStreams = 0;
      pause = null;
    },

    embed(request) {
      provider.embedCalls.push({ ...request, texts: [...request.texts] });
      const failure = takeFailure();
      if (failure !== null) {
        return Promise.reject(failure);
      }
      if (
        (noBatches && request.texts.length > 1) ||
        (refused !== null && request.texts.some(refused))
      ) {
        return Promise.reject(new AiProviderError('invalid_request'));
      }
      succeeded.push(...request.texts);
      return Promise.resolve({
        vectors: request.texts.map((text) => fakeEmbedding(text, request.dimensions)),
        inputTokens: request.texts.reduce((sum, text) => sum + Math.ceil(text.length / 4), 0),
      });
    },

    generate(request) {
      provider.generateCalls.push(request);
      const failure = takeFailure();
      if (failure !== null) {
        return Promise.reject(failure);
      }
      const text = provider.answers.shift() ?? provider.answer;
      return Promise.resolve({
        text,
        inputTokens: Math.ceil(request.prompt.length / 4),
        outputTokens: Math.ceil(text.length / 4),
      });
    },

    async *stream(request): AsyncGenerator<StreamPart> {
      const { signal, ...rest } = request;
      provider.streamCalls.push(rest);
      const failure = takeFailure();
      if (failure !== null) {
        throw failure;
      }
      const stopped = pause;
      pause = null;
      const aborted = () => {
        provider.abortedStreams += 1;
        return new AiProviderError('aborted');
      };

      const parts = [...provider.streamParts];
      let written = '';
      for (let index = 0; index < parts.length; index += 1) {
        if (signal?.aborted === true) {
          throw aborted();
        }
        if (provider.streamFailAfter !== null && index >= provider.streamFailAfter) {
          throw new AiProviderError('unavailable');
        }
        const text = parts[index] ?? '';
        written += text;
        const last = index === parts.length - 1;
        yield {
          text,
          inputTokens: last ? Math.ceil(request.prompt.length / 4) : null,
          outputTokens: last ? Math.ceil(written.length / 4) : null,
        };
        if (index === 0 && stopped !== null) {
          stopped.reached();
          const abortedWhileStopped = new Promise<void>((resolve) => {
            if (signal?.aborted === true) {
              resolve();
            }
            signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          await Promise.race([stopped.released, abortedWhileStopped]);
        }
      }
      if (signal?.aborted === true) {
        throw aborted();
      }
    },

    hasModel(model) {
      const failure = takeFailure();
      if (failure !== null) {
        return Promise.reject(failure);
      }
      return Promise.resolve(!provider.missingModels.has(model));
    },
  };
  return provider;
}
