import type { ChatMessageBody, ChatScope, ChatSource } from '@codeatlas/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  askQuestion,
  chatSessionQueryKey,
  chatSessionsQueryKey,
  createChatSession,
  deleteChatSession,
  fetchChatSession,
  fetchChatSessions,
  renameChatSession,
  type AnswerOutcome,
} from '../../lib/api/chat';
import { aiUsageQueryKey } from '../../lib/api/search';

/** The user's sessions of a repository, a page at a time, most recently used first. */
export function useChatSessions(repositoryId: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: chatSessionsQueryKey(repositoryId),
    queryFn: ({ pageParam, signal }) => fetchChatSessions(repositoryId, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.meta.nextCursor,
    enabled,
  });
}

/** One session with its messages; idle without a session. */
export function useChatSession(repositoryId: string, sessionId: string | null) {
  return useQuery({
    queryKey: chatSessionQueryKey(repositoryId, sessionId ?? 'none'),
    queryFn: ({ signal }) => fetchChatSession(repositoryId, sessionId ?? '', signal),
    enabled: sessionId !== null,
  });
}

export function useCreateChatSession(repositoryId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (scope: ChatScope | null) =>
      createChatSession(repositoryId, scope === null ? {} : { scope }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: chatSessionsQueryKey(repositoryId) }),
  });
}

export function useRenameChatSession(repositoryId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionId, title }: { sessionId: string; title: string }) =>
      renameChatSession(repositoryId, sessionId, title),
    onSuccess: (session) =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: chatSessionsQueryKey(repositoryId) }),
        queryClient.invalidateQueries({ queryKey: chatSessionQueryKey(repositoryId, session.id) }),
      ]),
  });
}

export function useDeleteChatSession(repositoryId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (sessionId: string) => deleteChatSession(repositoryId, sessionId),
    onSuccess: (_result, sessionId) => {
      queryClient.removeQueries({ queryKey: chatSessionQueryKey(repositoryId, sessionId) });
      return queryClient.invalidateQueries({ queryKey: chatSessionsQueryKey(repositoryId) });
    },
  });
}

/** An answer while it is being written. */
export interface StreamingAnswer {
  sessionId: string;
  question: string;
  /** The sources it may cite; `null` until the answer starts. */
  sources: ChatSource[] | null;
  /** What the model has written so far, citations of unknown sources included. */
  text: string;
}

/** How asking ended; `stopped` when the user stopped it. */
export type AskOutcome = AnswerOutcome | { type: 'stopped'; started: boolean };

/**
 * Asks questions in a repository's chats, one at a time, and follows each answer as it
 * is written. When an answer ends (or is stopped, or breaks off) the stored session is
 * fetched again before the answer being written is put away, so the stored one takes its
 * place without a gap. Leaving the page stops an answer that is still being written.
 */
export function useAskQuestion(repositoryId: string) {
  const queryClient = useQueryClient();
  const controller = useRef<AbortController | null>(null);
  const [answer, setAnswer] = useState<StreamingAnswer | null>(null);

  useEffect(
    () => () => {
      controller.current?.abort();
    },
    [],
  );

  const mutation = useMutation({
    mutationFn: async ({
      sessionId,
      body,
    }: {
      sessionId: string;
      body: ChatMessageBody;
    }): Promise<AskOutcome> => {
      const abort = new AbortController();
      controller.current = abort;
      let started = false;
      setAnswer({ sessionId, question: body.content, sources: null, text: '' });
      try {
        return await askQuestion(
          repositoryId,
          sessionId,
          body,
          {
            onSources: (sources) => {
              started = true;
              setAnswer((current) => (current === null ? null : { ...current, sources }));
            },
            onDelta: (text) => {
              setAnswer((current) =>
                current === null ? null : { ...current, text: current.text + text },
              );
            },
          },
          abort.signal,
        );
      } catch (error) {
        if (abort.signal.aborted) {
          return { type: 'stopped', started };
        }
        throw error;
      } finally {
        if (controller.current === abort) {
          controller.current = null;
        }
        // Whatever happened, what is stored may have changed: the answer, the session's
        // title and place in the list, and the quota used.
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: chatSessionQueryKey(repositoryId, sessionId) }),
          queryClient.invalidateQueries({ queryKey: chatSessionsQueryKey(repositoryId) }),
          queryClient.invalidateQueries({ queryKey: aiUsageQueryKey }),
        ]);
        setAnswer(null);
      }
    },
  });

  const stop = useCallback(() => {
    controller.current?.abort();
  }, []);

  return { ...mutation, answer, stop };
}
