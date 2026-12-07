import type { ChatMessageBody, ChatScope, Repository } from '@codeatlas/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ErrorMessage } from '../components/ErrorMessage';
import { chatUsageText, questionErrorText, storedMessagesBeside } from '../features/chat/labels';
import { AnswerView, QuestionView, StreamingAnswerView } from '../features/chat/Messages';
import { useAskQuestion, useChatSession, useCreateChatSession } from '../features/chat/queries';
import { QuestionForm } from '../features/chat/QuestionForm';
import { SessionHeader } from '../features/chat/SessionHeader';
import { SessionList } from '../features/chat/SessionList';
import { useRepository } from '../features/indexing/queries';
import { AcknowledgeDialog } from '../features/repositories/AcknowledgeDialog';
import { UsageIndicator } from '../features/search/UsageIndicator';
import { chatSessionQueryKey } from '../lib/api/chat';
import { ApiClientError } from '../lib/api/client';

const LINK_CLASS =
  'text-sm text-sky-400 underline-offset-4 hover:text-sky-300 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400';
const NOTICE_CLASS =
  'max-w-xl rounded-md border border-amber-800 bg-amber-950/40 px-3 py-2 text-sm text-amber-100';

function isMissing(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    (error.code === 'NOT_FOUND' || error.code === 'VALIDATION_ERROR')
  );
}

function needsAcknowledgement(repository: Repository): boolean {
  return repository.isPrivate && !repository.aiProcessingAcknowledged;
}

/** Why a refused question was refused, with the way forward where there is one. */
function QuestionError({ error, onAcknowledge }: { error: unknown; onAcknowledge: () => void }) {
  const text = questionErrorText(error);
  if (text === null) {
    return <ErrorMessage title="Could not ask the question" error={error} />;
  }
  return (
    <div role="alert" className={NOTICE_CLASS}>
      <p>{text}</p>
      {error instanceof ApiClientError && error.code === 'AI_ACK_REQUIRED' ? (
        <button
          type="button"
          onClick={onAcknowledge}
          className="mt-2 rounded-md border border-amber-700 px-3 py-1 text-amber-100 hover:bg-amber-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-400"
        >
          Review AI processing…
        </button>
      ) : null}
    </div>
  );
}

/**
 * Questions about one repository, answered from its code with citations. The open chat is
 * part of the address, so reloading the page brings it back.
 */
export function ChatPage() {
  const { repositoryId = '', sessionId: sessionParam } = useParams();
  const sessionId = sessionParam ?? null;
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const repository = useRepository(repositoryId);
  const data = repository.data;
  const readable = data !== undefined && data.status !== 'access_revoked';
  const askable = readable && data.indexedCommitSha !== null;

  const session = useChatSession(repositoryId, askable ? sessionId : null);
  const create = useCreateChatSession(repositoryId);
  const ask = useAskQuestion(repositoryId);

  const [draft, setDraft] = useState('');
  const [scopeText, setScopeText] = useState('');
  const [acknowledging, setAcknowledging] = useState(false);

  // The scope field starts from the scope of the open chat, once per chat.
  const [scopeFor, setScopeFor] = useState<string | null>(null);
  const scopeKey = sessionId === null ? 'new' : (session.data?.id ?? null);
  if (scopeKey !== null && scopeKey !== scopeFor) {
    setScopeFor(scopeKey);
    setScopeText(sessionId === null ? '' : (session.data?.scope?.pathPrefix ?? ''));
  }

  const answering = ask.answer !== null || create.isPending;
  const pending = ask.answer !== null && ask.answer.sessionId === sessionId ? ask.answer : null;
  const messages = storedMessagesBeside(session.data?.messages ?? [], pending?.question ?? null);
  // What became of the last question, shown with the chat it was asked in.
  const lastAskedHere = ask.variables?.sessionId === sessionId;

  const bottom = useRef<HTMLDivElement>(null);
  const pendingLength = pending?.text.length ?? 0;
  useEffect(() => {
    const target = bottom.current;
    // Not every environment can scroll (the test one cannot).
    if (target !== null && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'end' });
    }
  }, [messages.length, pendingLength]);

  function onAsk(content: string, scope: ChatScope | null) {
    ask.reset();
    create.reset();
    setDraft('');
    // A question that was not taken (refused, or stopped before its answer began) is
    // stored nowhere, so it goes back into the box.
    const restore = () => {
      setDraft((current) => (current === '' ? content : current));
    };
    const send = (id: string, body: ChatMessageBody) => {
      ask.mutate(
        { sessionId: id, body },
        {
          onError: restore,
          onSuccess: (outcome) => {
            if (outcome.type === 'stopped' && !outcome.started) {
              restore();
            }
          },
        },
      );
    };

    if (sessionId === null) {
      create.mutate(scope, {
        onSuccess: (created) => {
          // Known to be empty: no need to ask the server, whose answer could cross the question.
          queryClient.setQueryData(chatSessionQueryKey(repositoryId, created.id), {
            ...created,
            messages: [],
          });
          void navigate(`/repos/${repositoryId}/chat/${created.id}`);
          send(created.id, { content });
        },
        onError: restore,
      });
      return;
    }

    const current = session.data?.scope?.pathPrefix ?? '';
    const wanted = scope?.pathPrefix ?? '';
    // A scope other than the chat's applies to this question only; empty means everything.
    send(sessionId, wanted === current ? { content } : { content, scope: { pathPrefix: wanted } });
  }

  if (repository.isPending) {
    return (
      <p role="status" className="text-sm text-slate-400">
        Loading repository…
      </p>
    );
  }

  if (repository.isError) {
    return (
      <div className="space-y-4">
        <Link to="/repos" className={LINK_CLASS}>
          ← All repositories
        </Link>
        {isMissing(repository.error) ? (
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">Repository not found</h1>
            <p className="mt-1 text-sm text-slate-400">
              It may have been disconnected, or it is not one of yours.
            </p>
          </div>
        ) : (
          <ErrorMessage
            title="Could not load this repository"
            error={repository.error}
            onRetry={() => void repository.refetch()}
          />
        )}
      </div>
    );
  }

  const heading = (
    <div>
      <Link to={`/repos/${repositoryId}`} className={LINK_CLASS}>
        ← {repository.data.fullName}
      </Link>
      <h1 className="mt-3 text-2xl font-semibold tracking-tight">Ask</h1>
    </div>
  );

  if (!askable) {
    return (
      <div className="space-y-4">
        {heading}
        <p className={NOTICE_CLASS}>
          {repository.data.status === 'access_revoked'
            ? 'GitHub no longer lets CodeAtlas read this repository, so questions about it cannot be answered.'
            : 'This repository has not been indexed yet. Questions can be asked once its first index is done.'}
        </p>
      </div>
    );
  }

  const blockedByAcknowledgement = needsAcknowledgement(repository.data);
  const sessionMissing = sessionId !== null && session.isError && isMissing(session.error);
  const outcome = lastAskedHere ? ask.data : undefined;

  return (
    <div className="space-y-6">
      {heading}

      <div className="grid gap-6 lg:grid-cols-[16rem_minmax(0,1fr)]">
        <SessionList repositoryId={repositoryId} activeSessionId={sessionId} />

        <section aria-label="Conversation" className="min-w-0 space-y-4">
          {blockedByAcknowledgement ? (
            <div className={NOTICE_CLASS}>
              <p>
                This repository is private. Answering a question sends parts of its code to
                Google&apos;s Gemini API, which CodeAtlas does only after you agree.
              </p>
              <button
                type="button"
                onClick={() => {
                  setAcknowledging(true);
                }}
                className="mt-2 rounded-md border border-amber-700 px-3 py-1 text-amber-100 hover:bg-amber-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-400"
              >
                Review AI processing…
              </button>
            </div>
          ) : null}

          {sessionId !== null && session.data !== undefined ? (
            <SessionHeader
              key={session.data.id}
              repositoryId={repositoryId}
              session={session.data}
              answering={pending !== null}
              onDeleted={() => {
                void navigate(`/repos/${repositoryId}/chat`, { replace: true });
              }}
            />
          ) : null}

          {sessionId !== null && session.isPending ? (
            <p role="status" className="text-sm text-slate-400">
              Loading the chat…
            </p>
          ) : null}
          {sessionMissing ? (
            <p className="text-sm text-slate-400">
              This chat was not found. It may have been deleted.{' '}
              <Link to={`/repos/${repositoryId}/chat`} className={LINK_CLASS}>
                Start a new chat
              </Link>
            </p>
          ) : null}
          {sessionId !== null && session.isError && !sessionMissing ? (
            <ErrorMessage
              title="Could not load the chat"
              error={session.error}
              onRetry={() => void session.refetch()}
            />
          ) : null}

          {sessionId === null && !create.isPending ? (
            <p className="text-sm text-slate-400">
              Ask how something works, where it happens, or what would be affected by a change.
              Answers are written from the indexed code and cite the files and lines they rely on.
            </p>
          ) : null}

          <ol aria-label="Messages" className="space-y-5">
            {messages.map((message) => (
              <li key={message.id}>
                {message.role === 'user' ? (
                  <QuestionView content={message.content} />
                ) : (
                  <AnswerView repository={repository.data} message={message} />
                )}
              </li>
            ))}
            {pending !== null ? (
              <>
                <li>
                  <QuestionView content={pending.question} />
                </li>
                <li>
                  <StreamingAnswerView repository={repository.data} answer={pending} />
                </li>
              </>
            ) : null}
          </ol>
          <div ref={bottom} />

          {create.isPending ? (
            <p role="status" className="text-sm text-slate-400">
              Starting a chat…
            </p>
          ) : null}
          {create.isError ? (
            <ErrorMessage title="Could not start a chat" error={create.error} />
          ) : null}
          {lastAskedHere && ask.isError ? (
            <QuestionError
              error={ask.error}
              onAcknowledge={() => {
                setAcknowledging(true);
              }}
            />
          ) : null}
          {outcome?.type === 'error' ? (
            <p role="alert" className={NOTICE_CLASS}>
              The answer broke off: {outcome.event.message} What was written is kept above.
            </p>
          ) : null}

          {sessionMissing ? null : (
            <QuestionForm
              draft={draft}
              onDraftChange={setDraft}
              scopeText={scopeText}
              onScopeTextChange={setScopeText}
              answering={answering}
              disabledReason={
                blockedByAcknowledgement
                  ? 'Questions can be asked once you agree to AI processing for this private repository.'
                  : null
              }
              onAsk={onAsk}
              onStop={ask.stop}
            />
          )}
          <UsageIndicator describe={chatUsageText} />
        </section>
      </div>

      {acknowledging ? (
        <AcknowledgeDialog
          repository={repository.data}
          onClose={() => {
            setAcknowledging(false);
          }}
        />
      ) : null}
    </div>
  );
}
