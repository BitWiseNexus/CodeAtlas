import { describe, expect, it } from 'vitest';
import { allowsAiProcessing } from './consent.js';
import {
  codeQueryText,
  documentText,
  estimateTokens,
  MAX_EMBEDDING_CHARACTERS,
} from './embeddingText.js';

describe('documentText', () => {
  it('puts the title and the text into the format the embedding model expects', () => {
    expect(documentText('src/app.ts > main (function)', 'export function main() {}')).toBe(
      'title: src/app.ts > main (function) | text: export function main() {}',
    );
  });

  it('says "none" when there is no title', () => {
    expect(documentText(null, 'body')).toBe('title: none | text: body');
    expect(documentText('  ', 'body')).toBe('title: none | text: body');
  });

  it('keeps the title on one line and free of the separator', () => {
    expect(documentText('a | b\nc', 'body')).toBe('title: a   b c | text: body');
  });

  it('cuts a text the model could not read whole', () => {
    const text = documentText('t', 'x'.repeat(MAX_EMBEDDING_CHARACTERS * 2));
    expect(text).toHaveLength(MAX_EMBEDDING_CHARACTERS);
    expect(text.startsWith('title: t | text: xxx')).toBe(true);
  });
});

describe('codeQueryText', () => {
  it('marks a query as a search for code', () => {
    expect(codeQueryText('where are tokens refreshed')).toBe(
      'task: code retrieval | query: where are tokens refreshed',
    );
  });
});

describe('estimateTokens', () => {
  it('counts four characters as a token, rounded up', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
  });
});

describe('allowsAiProcessing', () => {
  it('lets public code be sent, and private code only once that was agreed to', () => {
    expect(allowsAiProcessing({ isPrivate: false, aiProcessingAckAt: null })).toBe(true);
    expect(allowsAiProcessing({ isPrivate: true, aiProcessingAckAt: null })).toBe(false);
    expect(allowsAiProcessing({ isPrivate: true, aiProcessingAckAt: new Date() })).toBe(true);
  });
});
