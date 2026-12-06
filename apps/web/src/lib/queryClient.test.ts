import { describe, expect, it } from 'vitest';
import { currentUserQueryKey } from './api/auth';
import { ApiClientError } from './api/client';
import { createQueryClient } from './queryClient';

const USER = { id: 'u1', login: 'octocat', name: null, avatarUrl: null };

function failingWith(error: unknown) {
  return () => Promise.reject(error instanceof Error ? error : new Error('failed'));
}

describe('createQueryClient', () => {
  it('marks the user as signed out when any query is answered with UNAUTHENTICATED', async () => {
    const queryClient = createQueryClient();
    queryClient.setQueryData(currentUserQueryKey, USER);

    await queryClient
      .fetchQuery({
        queryKey: ['repositories'],
        queryFn: failingWith(new ApiClientError('UNAUTHENTICATED', 'Sign in', { status: 401 })),
      })
      .catch(() => undefined);

    expect(queryClient.getQueryData(currentUserQueryKey)).toBeNull();
  });

  it('does the same for a failing mutation', async () => {
    const queryClient = createQueryClient();
    queryClient.setQueryData(currentUserQueryKey, USER);

    await queryClient
      .getMutationCache()
      .build(queryClient, {
        mutationFn: failingWith(new ApiClientError('UNAUTHENTICATED', 'Sign in', { status: 401 })),
      })
      .execute(undefined)
      .catch(() => undefined);

    expect(queryClient.getQueryData(currentUserQueryKey)).toBeNull();
  });

  it('keeps the user for every other error', async () => {
    const queryClient = createQueryClient();
    queryClient.setQueryData(currentUserQueryKey, USER);

    for (const error of [
      new ApiClientError('NOT_FOUND', 'Missing', { status: 404 }),
      new ApiClientError('CSRF_REJECTED', 'Rejected', { status: 403 }),
      new ApiClientError('GITHUB_REAUTH_REQUIRED', 'Sign in again', { status: 401 }),
      new ApiClientError('NETWORK_ERROR', 'Unreachable'),
    ]) {
      await queryClient
        .fetchQuery({ queryKey: ['thing', error.code], queryFn: failingWith(error), retry: false })
        .catch(() => undefined);
    }

    expect(queryClient.getQueryData(currentUserQueryKey)).toEqual(USER);
  });

  it('does not retry client errors but retries other failures once', async () => {
    const queryClient = createQueryClient();
    let notFoundCalls = 0;
    let networkCalls = 0;

    await queryClient
      .fetchQuery({
        queryKey: ['not-found'],
        queryFn: () => {
          notFoundCalls += 1;
          return Promise.reject(new ApiClientError('NOT_FOUND', 'Missing', { status: 404 }));
        },
      })
      .catch(() => undefined);
    await queryClient
      .fetchQuery({
        queryKey: ['network'],
        retryDelay: 1,
        queryFn: () => {
          networkCalls += 1;
          return Promise.reject(new ApiClientError('NETWORK_ERROR', 'Unreachable'));
        },
      })
      .catch(() => undefined);

    expect(notFoundCalls).toBe(1);
    expect(networkCalls).toBe(2);
  });
});
