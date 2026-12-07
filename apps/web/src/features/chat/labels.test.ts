import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../../lib/api/client';
import { AI_USAGE, CHAT_ANSWER, CHAT_QUESTION, GREETER_CITATION } from '../../test/fixtures';
import {
  chatUsageText,
  explorerLink,
  githubPermalink,
  locationText,
  parentDirectory,
  questionErrorText,
  scopeFromInput,
  storedMessagesBeside,
} from './labels';

const SHA = '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d';

describe('chat labels', () => {
  it('names a location by path and lines', () => {
    expect(locationText(GREETER_CITATION)).toBe('src/service.ts:4–8');
    expect(locationText({ path: 'a.ts', startLine: 3, endLine: 3 })).toBe('a.ts:3');
  });

  it('finds the directory of a file', () => {
    expect(parentDirectory('src/auth/login.ts')).toBe('src/auth');
    expect(parentDirectory('README.md')).toBe('');
  });

  it('links the cited lines in the file explorer', () => {
    expect(explorerLink('repo-1', 'file-1', GREETER_CITATION)).toBe(
      '/repos/repo-1/files?file=file-1&lines=4-8',
    );
  });

  it('links the cited lines on GitHub at the commit the answer read', () => {
    const url = 'https://github.com/octocat/Hello-World';

    expect(githubPermalink(url, SHA, GREETER_CITATION)).toBe(
      `${url}/blob/${SHA}/src/service.ts#L4-L8`,
    );
    expect(
      githubPermalink(`${url}/`, SHA, { path: 'docs/a b#1.md', startLine: 2, endLine: 2 }),
    ).toBe(`${url}/blob/${SHA}/docs/a%20b%231.md#L2`);
    // Without the address or the commit there is nothing to link to.
    expect(githubPermalink(null, SHA, GREETER_CITATION)).toBeNull();
    expect(githubPermalink(url, null, GREETER_CITATION)).toBeNull();
    expect(githubPermalink(url, '../../evil', GREETER_CITATION)).toBeNull();
  });

  it('reads the scope field: empty is the whole repository, a bad path is refused', () => {
    expect(scopeFromInput('')).toBeNull();
    expect(scopeFromInput('  /src/auth/ ')).toEqual({ pathPrefix: 'src/auth' });
    expect(scopeFromInput('src/../secrets')).toBeUndefined();
  });

  it('explains the refusals of a question that have a way forward', () => {
    expect(
      questionErrorText(
        new ApiClientError('AI_QUOTA_EXHAUSTED', 'The AI quota is used up for now.', {
          status: 429,
          details: { resetsAt: '2026-12-09T08:00:00.000Z' },
        }),
      ),
    ).toMatch(/^The AI quota for chat is used up until .+\.$/);
    expect(questionErrorText(new ApiClientError('AI_QUOTA_EXHAUSTED', 'x', { status: 429 }))).toBe(
      'The AI quota for chat is used up for now. Try again later.',
    );
    expect(questionErrorText(new ApiClientError('AI_ACK_REQUIRED', 'x', { status: 403 }))).toMatch(
      /private/,
    );
    expect(
      questionErrorText(new ApiClientError('REPOSITORY_NOT_READY', 'x', { status: 409 })),
    ).toMatch(/not been indexed/);
    expect(questionErrorText(new ApiClientError('RATE_LIMITED', 'x', { status: 429 }))).toMatch(
      /Wait a minute/,
    );
    expect(questionErrorText(new ApiClientError('AI_UNAVAILABLE', 'x', { status: 503 }))).toMatch(
      /no AI key/,
    );
    expect(
      questionErrorText(
        new ApiClientError('AI_UNAVAILABLE', 'The AI service could not be reached.', {
          status: 502,
        }),
      ),
    ).toBe('The AI service could not be reached. Try again in a moment.');
    // Anything else is shown as the API said it.
    expect(questionErrorText(new ApiClientError('NOT_FOUND', 'x', { status: 404 }))).toBeNull();
    expect(questionErrorText(new Error('x'))).toBeNull();
  });

  it('leaves out the stored copy of the question being answered', () => {
    const asked = {
      ...CHAT_QUESTION,
      id: '0193a5c2-7b1e-7c3a-9f00-0000000000d4',
      content: 'And then?',
    };
    const writing = {
      ...CHAT_ANSWER,
      id: '0193a5c2-7b1e-7c3a-9f00-0000000000d5',
      status: 'streaming' as const,
    };
    const stored = [CHAT_QUESTION, CHAT_ANSWER, asked, writing];

    expect(storedMessagesBeside(stored, 'And then?')).toEqual([CHAT_QUESTION, CHAT_ANSWER]);
    // Read before the server stored the question: nothing to leave out.
    expect(storedMessagesBeside([CHAT_QUESTION, CHAT_ANSWER], 'And then?')).toEqual([
      CHAT_QUESTION,
      CHAT_ANSWER,
    ]);
    expect(storedMessagesBeside(stored, null)).toBe(stored);
  });

  it('describes the use of the chat model today', () => {
    expect(chatUsageText(AI_USAGE)).toMatch(
      /^AI usage today: 0 of 500 chat requests \(a question uses one or two\) · resets /,
    );
    expect(chatUsageText({ ...AI_USAGE, configured: false, roles: [] })).toMatch(/no AI key/);
    expect(chatUsageText({ ...AI_USAGE, roles: [] })).toBeNull();
  });
});
