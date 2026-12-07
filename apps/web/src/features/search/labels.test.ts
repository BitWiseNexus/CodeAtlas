import type { SearchResponse } from '@codeatlas/shared';
import { describe, expect, it } from 'vitest';
import { AI_USAGE } from '../../test/fixtures';
import { formatDateTime } from '../indexing/labels';
import {
  matchLabel,
  readSearchState,
  semanticNotice,
  toSearchBody,
  usageText,
  type SearchFormValues,
} from './labels';

const FORM: SearchFormValues = {
  query: '  where are sessions renewed?  ',
  mode: 'hybrid',
  directory: '',
  languages: '',
  kind: '',
};

function meta(semantic: SearchResponse['meta']['semantic']): SearchResponse['meta'] {
  return { mode: 'hybrid', semantic, embeddedChunks: 120, totalChunks: 1400 };
}

describe('toSearchBody', () => {
  it('turns what was typed into a request', () => {
    expect(toSearchBody(FORM)).toEqual({
      query: 'where are sessions renewed?',
      mode: 'hybrid',
      limit: 20,
      filters: { pathPrefix: '', languages: [], kinds: [] },
    });
  });

  it('reads the filters the way people type them', () => {
    expect(
      toSearchBody({
        ...FORM,
        mode: 'lexical',
        directory: ' /src/auth/ ',
        languages: 'TypeScript,  Python ,',
        kind: 'class',
      }),
    ).toMatchObject({
      mode: 'lexical',
      filters: { pathPrefix: 'src/auth', languages: ['TypeScript', 'Python'], kinds: ['class'] },
    });
  });

  it('gives nothing for what cannot be searched', () => {
    expect(toSearchBody({ ...FORM, query: '   ' })).toBeNull();
    expect(toSearchBody({ ...FORM, query: 'x'.repeat(501) })).toBeNull();
    expect(toSearchBody({ ...FORM, directory: '../outside' })).toBeNull();
  });
});

describe('readSearchState', () => {
  it('reads back a search that was put into the history entry', () => {
    const body = toSearchBody({ ...FORM, directory: 'src' });

    expect(readSearchState({ search: body })).toEqual(body);
  });

  it('ignores anything else found there', () => {
    expect(readSearchState(null)).toBeNull();
    expect(readSearchState(undefined)).toBeNull();
    expect(readSearchState('search')).toBeNull();
    expect(readSearchState({})).toBeNull();
    expect(readSearchState({ search: { query: '' } })).toBeNull();
    expect(readSearchState({ search: { query: 'ok', mode: 'everything' } })).toBeNull();
    expect(readSearchState({ search: { query: 'ok', extra: 1 } })).toBeNull();
  });
});

describe('semanticNotice', () => {
  it('says nothing when the search by meaning took part, or was not asked for', () => {
    expect(semanticNotice(meta('used'))).toBeNull();
    expect(semanticNotice(meta('not_requested'))).toBeNull();
  });

  it('says how far the embedding is', () => {
    expect(semanticNotice(meta('partial'))).toBe(
      'The code is still being embedded: 120 of 1,400 chunks can be found by meaning so far.',
    );
  });

  it('explains every reason for falling back to words and names', () => {
    expect(semanticNotice(meta('not_configured'))).toMatch(/^This server has no AI key\./);
    expect(semanticNotice(meta('ack_required'))).toMatch(/private and AI processing has not/);
    expect(semanticNotice(meta('no_embeddings'))).toMatch(/has not been embedded yet/);
    expect(semanticNotice(meta('quota_exhausted'))).toMatch(/quota is used up for now/);
    expect(semanticNotice(meta('unavailable'))).toMatch(/could not be reached/);
    for (const status of [
      'not_configured',
      'ack_required',
      'no_embeddings',
      'quota_exhausted',
      'unavailable',
    ] as const) {
      expect(semanticNotice(meta(status))).toMatch(/matched by words and names only\.$/);
    }
  });
});

describe('usageText', () => {
  it('says how much of the embedding quota is used today and when it resets', () => {
    expect(usageText(AI_USAGE)).toBe(
      `AI usage today: 412 of 1,000 embedding requests · resets ${formatDateTime(AI_USAGE.resetsAt)}`,
    );
  });

  it('says until when the service has paused the server', () => {
    const blockedUntil = '2026-12-07T16:30:00.000Z';
    const usage = {
      ...AI_USAGE,
      roles: AI_USAGE.roles.map((role) =>
        role.role === 'embedding' ? { ...role, blockedUntil } : role,
      ),
    };

    expect(usageText(usage)).toBe(
      `AI usage today: 412 of 1,000 embedding requests · paused by the AI service until ${formatDateTime(blockedUntil)}`,
    );
  });

  it('says so when the server has no AI key', () => {
    expect(usageText({ configured: false, resetsAt: AI_USAGE.resetsAt, roles: [] })).toBe(
      'AI features are off on this server: no AI key is configured.',
    );
  });

  it('says nothing when the embedding role is not reported', () => {
    expect(usageText({ ...AI_USAGE, roles: [] })).toBeNull();
  });
});

describe('matchLabel', () => {
  it('names each way a result can be found', () => {
    expect(matchLabel('vector')).toBe('Meaning');
    expect(matchLabel('lexical')).toBe('Words');
    expect(matchLabel('symbol')).toBe('Name');
  });
});
