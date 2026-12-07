import type { ChatCitation, ChatMessage, Repository } from '@codeatlas/shared';
import { useCallback, useMemo, useState } from 'react';
import { Markdown } from '../../components/Markdown';
import { CitationChip, CitationPreview } from './Citations';
import { locationText } from './labels';
import type { StreamingAnswer } from './queries';

/** A question as the user typed it: plain text, line breaks kept. */
export function QuestionView({ content }: { content: string }) {
  return (
    <article aria-label="Question" className="flex justify-end">
      <p className="max-w-[85%] rounded-lg bg-slate-800 px-4 py-2 text-sm whitespace-pre-wrap text-slate-100">
        {content}
      </p>
    </article>
  );
}

interface AnswerBodyProps {
  repository: Repository;
  text: string;
  /** The sources the text may cite. A citation of any other source is left out. */
  citations: readonly ChatCitation[];
  commitSha: string | null;
  /** List the cited sources under the text. */
  listSources: boolean;
}

/** An answer's text with its citations as chips, and the source that is open, if one is. */
function AnswerBody({ repository, text, citations, commitSha, listSources }: AnswerBodyProps) {
  const [openRef, setOpenRef] = useState<string | null>(null);
  const byRef = useMemo(
    () => new Map(citations.map((citation) => [citation.ref, citation])),
    [citations],
  );
  const toggle = useCallback((ref: string) => {
    setOpenRef((current) => (current === ref ? null : ref));
  }, []);
  const renderCitation = useCallback(
    (ref: string) => {
      const citation = byRef.get(ref);
      return citation === undefined ? null : (
        <CitationChip citation={citation} open={openRef === ref} onToggle={toggle} />
      );
    },
    [byRef, openRef, toggle],
  );
  const open = openRef === null ? undefined : byRef.get(openRef);

  return (
    <div className="space-y-3">
      <Markdown renderCitation={renderCitation}>{text}</Markdown>
      {listSources && citations.length > 0 ? (
        <div>
          <h3 className="text-xs font-medium text-slate-400">Sources</h3>
          <ul className="mt-1 space-y-0.5">
            {citations.map((citation) => (
              <li key={citation.ref} className="flex items-baseline gap-1 text-xs">
                <CitationChip
                  citation={citation}
                  open={openRef === citation.ref}
                  onToggle={toggle}
                />
                <span className="font-mono break-all text-slate-300">{locationText(citation)}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {open !== undefined ? (
        <CitationPreview
          repository={repository}
          citation={open}
          commitSha={commitSha}
          onClose={() => {
            setOpenRef(null);
          }}
        />
      ) : null}
    </div>
  );
}

const NOTE_CLASS = 'rounded-md border px-3 py-1.5 text-xs';

/** A stored answer: its text, its sources, and what to keep in mind about it. */
export function AnswerView({
  repository,
  message,
}: {
  repository: Repository;
  message: ChatMessage;
}) {
  return (
    <article aria-label="Answer" className="space-y-2">
      <AnswerBody
        repository={repository}
        text={message.content}
        citations={message.citations}
        commitSha={message.commitSha}
        listSources
      />
      {message.status === 'error' ? (
        <p className={`${NOTE_CLASS} border-amber-800 bg-amber-950/40 text-amber-100`}>
          This answer is incomplete: it was stopped, or the AI service broke off.
        </p>
      ) : null}
      {message.status === 'streaming' ? (
        <p className={`${NOTE_CLASS} border-slate-700 text-slate-300`}>
          This answer was still being written when the chat was loaded. Reload to see how it ended.
        </p>
      ) : null}
      {message.status === 'complete' && message.grounded === false ? (
        <p role="note" className={`${NOTE_CLASS} border-amber-800 bg-amber-950/40 text-amber-100`}>
          Not grounded in the code: this answer cites no source from the repository, so check it
          before relying on it.
        </p>
      ) : null}
      {message.commitSha !== null ? (
        <p className="text-[11px] text-slate-500">
          Read from commit <span className="font-mono">{message.commitSha.slice(0, 7)}</span>
          {message.model !== null ? ` · ${message.model}` : ''}
        </p>
      ) : null}
    </article>
  );
}

/** The answer being written: the text so far, its citations as they appear. */
export function StreamingAnswerView({
  repository,
  answer,
}: {
  repository: Repository;
  answer: StreamingAnswer;
}) {
  return (
    <article aria-label="Answer" aria-busy="true" className="space-y-2">
      {answer.sources === null ? (
        <p role="status" className="text-sm text-slate-400">
          Reading the code…
        </p>
      ) : (
        <>
          <AnswerBody
            repository={repository}
            text={answer.text}
            citations={answer.sources}
            commitSha={null}
            listSources={false}
          />
          <p role="status" className="text-xs text-slate-500">
            Writing… (read {answer.sources.length.toLocaleString()}{' '}
            {answer.sources.length === 1 ? 'source' : 'sources'})
          </p>
        </>
      )}
    </article>
  );
}
