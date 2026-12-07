import {
  chatCitationSchema,
  chatScopeSchema,
  DEFAULT_CHAT_TITLE,
  type ChatCitation,
  type ChatDoneEvent,
  type ChatErrorEvent,
  type ChatMessage,
  type ChatMessageBody,
  type ChatScope,
  type ChatSession,
  type ChatSessionDetail,
  type ChatSessionsQuery,
  type ChatSource,
  type CreateChatSessionBody,
} from '@codeatlas/shared';
import { z } from 'zod';
import { AiCallError, AiQuotaError, estimateTokens, type Ai } from '../../ai/index.js';
import { allowsAiProcessing } from '../../ai/consent.js';
import type {
  ChatMessage as ChatMessageRow,
  ChatSession as ChatSessionRow,
  Prisma,
  Repository,
} from '../../generated/prisma/client.js';
import type { Db } from '../../lib/db.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { Redis } from '../../lib/redis.js';
import type { CodeService } from '../parsing/service.js';
import type { SearchService } from '../search/service.js';
import { validateCitations } from './citations.js';
import { DEFAULT_CONTEXT_TOKENS, relationshipNotes, selectSources } from './context.js';
import {
  ANSWER_SETTINGS,
  ANSWER_SYSTEM_INSTRUCTION,
  CHAT_PROMPT_VERSION,
  CONDENSE_SETTINGS,
  CONDENSE_SYSTEM_INSTRUCTION,
  parseCondensed,
  renderAnswerPrompt,
  renderCondensePrompt,
  type HistoryTurn,
} from './prompts.js';
import { readRelationships, retrieveCandidates, SEED_COUNT } from './retrieval.js';

/** Earlier messages given to the model with a follow-up question: three exchanges. */
const HISTORY_MESSAGES = 6;
/** What the overview and relationship notes are allowed, in estimated tokens. */
const OVERVIEW_TOKENS = 400;
const NOTES_TOKENS = 1000;
/** The overview of a repository at a commit is kept this long. */
const OVERVIEW_TTL_SECONDS = 24 * 60 * 60;
/** Longest title taken from a first question. */
const TITLE_CHARACTERS = 80;
/** Most top-level entries and languages the overview names. */
const OVERVIEW_ENTRIES = 20;
const OVERVIEW_LANGUAGES = 6;

const storedCitationsSchema = z.array(chatCitationSchema);

/**
 * Where an answer goes as it is written. The route turns these into server-sent events;
 * nothing is sent before `start`, so a failure before it can still be a normal error.
 */
export interface AnswerSink {
  /** Aborted when the client has gone away. */
  readonly signal: AbortSignal;
  start(sources: ChatSource[]): void;
  delta(text: string): void;
  done(event: ChatDoneEvent): void;
  error(event: ChatErrorEvent): void;
}

export interface ChatService {
  listSessions(
    repository: Repository,
    userId: string,
    query: ChatSessionsQuery,
  ): Promise<{ sessions: ChatSession[]; nextCursor: string | null }>;
  createSession(
    repository: Repository,
    userId: string,
    body: CreateChatSessionBody,
  ): Promise<ChatSession>;
  /** `null` when the user has no such session in this repository. */
  getSession(
    repository: Repository,
    userId: string,
    sessionId: string,
  ): Promise<ChatSessionDetail | null>;
  renameSession(
    repository: Repository,
    userId: string,
    sessionId: string,
    title: string,
  ): Promise<ChatSession | null>;
  /** False when there was no such session. */
  deleteSession(repository: Repository, userId: string, sessionId: string): Promise<boolean>;
  /**
   * Answers a question into `sink`. Throws an `AppError` for anything that goes wrong
   * before the answer starts; after that, failures end the answer with `sink.error`.
   */
  ask(
    repository: Repository,
    userId: string,
    sessionId: string,
    body: ChatMessageBody,
    sink: AnswerSink,
  ): Promise<void>;
}

export interface ChatServiceDependencies {
  db: Db;
  redis: Redis;
  logger: Logger;
  /** `null` when this server has no AI key: then nothing can be answered. */
  ai: Ai | null;
  search: SearchService;
  code: CodeService;
  /** Estimated tokens one answer's prompt may use. Tests make it small. */
  contextTokens?: number;
}

function toSession(row: ChatSessionRow): ChatSession {
  const scope = chatScopeSchema.safeParse(row.scope);
  return {
    id: row.id,
    repositoryId: row.repositoryId,
    title: row.title,
    scope: row.scope !== null && scope.success ? scope.data : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toMessage(row: ChatMessageRow): ChatMessage {
  const citations = storedCitationsSchema.safeParse(row.citations);
  return {
    id: row.id,
    role: row.role,
    content: row.content,
    status: row.status,
    citations: citations.success ? citations.data : [],
    grounded: row.grounded,
    commitSha: row.commitSha,
    model: row.model,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    createdAt: row.createdAt.toISOString(),
  };
}

/** A title from a first question: its first line, whitespace collapsed, shortened. */
export function titleFromQuestion(question: string): string {
  const line = question.split('\n').find((text) => text.trim() !== '') ?? question;
  const collapsed = line.replace(/\s+/g, ' ').trim();
  return collapsed.length <= TITLE_CHARACTERS
    ? collapsed
    : `${collapsed.slice(0, TITLE_CHARACTERS - 1).trimEnd()}…`;
}

/** The error a failed AI call is reported as, before or during an answer. */
function aiFailure(error: unknown): AppError | null {
  if (error instanceof AiQuotaError) {
    return new AppError('AI_QUOTA_EXHAUSTED', 429, 'The AI quota is used up for now.', {
      details: { resetsAt: error.retryAt.toISOString() },
    });
  }
  if (error instanceof AiCallError) {
    return new AppError(
      'AI_UNAVAILABLE',
      502,
      error.kind === 'blocked'
        ? 'The AI service returned no answer to this question.'
        : 'The AI service could not answer. Try again shortly.',
    );
  }
  return null;
}

export function createChatService(deps: ChatServiceDependencies): ChatService {
  const { db, redis, logger, ai, search, code } = deps;
  const contextTokens = deps.contextTokens ?? DEFAULT_CONTEXT_TOKENS;

  function findSession(repository: Repository, userId: string, sessionId: string) {
    // The repository and the user both: a session is only ever reached through its owner's
    // repository, so an ID from elsewhere is simply not found.
    return db.chatSession.findFirst({
      where: { id: sessionId, repositoryId: repository.id, userId },
    });
  }

  /** Name, languages and top-level layout of the repository, about 300 tokens. Cached. */
  async function overview(repository: Repository, commitSha: string): Promise<string> {
    const key = `chat:overview:${repository.id}:${commitSha}`;
    try {
      const cached = await redis.get(key);
      if (cached !== null) {
        return cached;
      }
    } catch {
      // The cache only saves two queries.
    }

    const [languages, root] = await Promise.all([
      db.file.groupBy({
        by: ['language'],
        where: { repositoryId: repository.id, language: { not: null } },
        _count: { _all: true },
      }),
      code.listDirectory(repository.id, ''),
    ]);
    const languageText = languages
      .sort(
        (a, b) =>
          b._count._all - a._count._all || ((a.language ?? '') < (b.language ?? '') ? -1 : 1),
      )
      .slice(0, OVERVIEW_LANGUAGES)
      .map((row) => `${row.language ?? ''} ${String(row._count._all)}`)
      .join(', ');
    const entries = (root?.entries ?? [])
      .slice()
      .sort((a, b) => {
        const weight = (entry: typeof a) => (entry.type === 'directory' ? entry.fileCount : 0);
        return weight(b) - weight(a);
      })
      .slice(0, OVERVIEW_ENTRIES)
      .map((entry) =>
        entry.type === 'directory'
          ? `${entry.name}/ (${String(entry.fileCount)} files)`
          : entry.name,
      );
    const lines = [
      `Repository ${repository.fullName}, indexed at commit ${commitSha.slice(0, 12)}.`,
      `Primary language: ${repository.primaryLanguage ?? 'unknown'}. Files by language: ${languageText === '' ? 'none' : languageText}.`,
      `Top level: ${entries.length === 0 ? 'nothing indexed' : entries.join(', ')}.`,
    ];
    if (repository.description !== null && repository.description.trim() !== '') {
      lines.splice(1, 0, `Description: ${repository.description.trim().slice(0, 300)}`);
    }
    const text = lines.join('\n');
    await redis.set(key, text, 'EX', OVERVIEW_TTL_SECONDS).catch(() => null);
    return text;
  }

  return {
    async listSessions(repository, userId, { limit, cursor }) {
      const base = { repositoryId: repository.id, userId };
      let after: Prisma.ChatSessionWhereInput = {};
      if (cursor !== undefined) {
        const last = await db.chatSession.findFirst({
          where: { ...base, id: cursor },
          select: { id: true, updatedAt: true },
        });
        if (last === null) {
          return { sessions: [], nextCursor: null };
        }
        after = {
          OR: [
            { updatedAt: { lt: last.updatedAt } },
            { updatedAt: last.updatedAt, id: { lt: last.id } },
          ],
        };
      }
      const rows = await db.chatSession.findMany({
        where: { ...base, ...after },
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      });
      const page = rows.slice(0, limit);
      return {
        sessions: page.map(toSession),
        nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
      };
    },

    async createSession(repository, userId, body) {
      const scope: ChatScope | undefined =
        body.scope === undefined || body.scope.pathPrefix === '' ? undefined : body.scope;
      const row = await db.chatSession.create({
        data: {
          userId,
          repositoryId: repository.id,
          title: DEFAULT_CHAT_TITLE,
          ...(scope === undefined ? {} : { scope }),
        },
      });
      return toSession(row);
    },

    async getSession(repository, userId, sessionId) {
      const session = await findSession(repository, userId, sessionId);
      if (session === null) {
        return null;
      }
      const messages = await db.chatMessage.findMany({
        where: { sessionId: session.id },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      return { ...toSession(session), messages: messages.map(toMessage) };
    },

    async renameSession(repository, userId, sessionId, title) {
      const session = await findSession(repository, userId, sessionId);
      if (session === null) {
        return null;
      }
      return toSession(await db.chatSession.update({ where: { id: session.id }, data: { title } }));
    },

    async deleteSession(repository, userId, sessionId) {
      const { count } = await db.chatSession.deleteMany({
        where: { id: sessionId, repositoryId: repository.id, userId },
      });
      return count > 0;
    },

    async ask(repository, userId, sessionId, body, sink) {
      const session = await findSession(repository, userId, sessionId);
      if (session === null) {
        throw new AppError('NOT_FOUND', 404, 'Chat session not found');
      }
      const commitSha = repository.indexedCommitSha;
      if (commitSha === null) {
        throw new AppError(
          'REPOSITORY_NOT_READY',
          409,
          'This repository has not been indexed yet.',
        );
      }
      if (ai === null) {
        throw new AppError('AI_UNAVAILABLE', 503, 'AI features are not configured on this server.');
      }
      if (!allowsAiProcessing(repository)) {
        throw new AppError(
          'AI_ACK_REQUIRED',
          403,
          'This repository is private. Agree to AI processing for it before asking questions.',
        );
      }
      const repositoryId = repository.id;
      const context = { priority: 'interactive', userId, repositoryId } as const;
      const question = body.content;

      // Earlier messages that were answered in full, oldest first.
      const earlier = await db.chatMessage.findMany({
        where: { sessionId: session.id, status: 'complete' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: HISTORY_MESSAGES,
        select: { role: true, content: true },
      });
      const history: HistoryTurn[] = earlier.reverse();
      const firstQuestion =
        (await db.chatMessage.count({ where: { sessionId: session.id } })) === 0;

      // A follow-up is rewritten to stand on its own before it is searched for; a first
      // question never is.
      let retrievalQuery = question;
      let condenseUsage = { inputTokens: 0, outputTokens: 0 };
      if (history.length > 0) {
        try {
          const condensed = await ai.generate(
            {
              role: 'fast',
              system: CONDENSE_SYSTEM_INSTRUCTION,
              prompt: renderCondensePrompt(history, question),
              ...CONDENSE_SETTINGS,
            },
            { feature: 'chat_condense', ...context },
          );
          retrievalQuery = parseCondensed(condensed.text, question);
          condenseUsage = {
            inputTokens: condensed.inputTokens ?? 0,
            outputTokens: condensed.outputTokens ?? 0,
          };
        } catch (error) {
          if (error instanceof AiQuotaError) {
            throw aiFailure(error) ?? error;
          }
          if (!(error instanceof AiCallError)) {
            throw error;
          }
          // The question as asked is still worth searching for.
          logger.warn(
            { repositoryId, kind: error.kind },
            'a follow-up question could not be rewritten',
          );
        }
      }

      const sessionScope = chatScopeSchema.safeParse(session.scope);
      const scope =
        body.scope ?? (session.scope !== null && sessionScope.success ? sessionScope.data : null);
      const ranking = await search.rank(repository, userId, {
        query: retrievalQuery,
        filters: { pathPrefix: scope?.pathPrefix ?? '', languages: [], kinds: [] },
        mode: 'hybrid',
        limit: SEED_COUNT,
        feature: 'chat',
      });
      const candidates = await retrieveCandidates(db, repositoryId, ranking.ranked);
      const overviewText = await overview(repository, commitSha);

      const fixedTokens =
        estimateTokens(ANSWER_SYSTEM_INSTRUCTION) +
        Math.max(estimateTokens(overviewText), OVERVIEW_TOKENS) +
        NOTES_TOKENS +
        estimateTokens(history.map((turn) => turn.content.slice(0, 1000)).join('\n')) +
        estimateTokens(question);
      const selected = selectSources(candidates, Math.max(0, contextTokens - fixedTokens));
      const notes = relationshipNotes(
        selected.sources,
        await readRelationships(db, repositoryId, selected.sources),
      );
      const top = ranking.ranked[0];
      const weakEvidence = top === undefined || top.matchedBy.length < 2;

      const prompt = renderAnswerPrompt({
        repository: { fullName: repository.fullName, commitSha },
        overview: overviewText,
        relationships: notes,
        sources: selected.sources,
        history,
        question,
        weakEvidence,
      });
      const sourceList: ChatSource[] = selected.sources.map((source) => ({
        ref: source.ref,
        chunkId: source.chunkId,
        path: source.path,
        startLine: source.startLine,
        endLine: source.endLine,
        symbol: source.symbols.length === 0 ? null : source.symbols.join(', '),
      }));
      const citable: ChatCitation[] = sourceList.map((source) => ({
        ref: source.ref,
        chunkId: source.chunkId,
        path: source.path,
        startLine: source.startLine,
        endLine: source.endLine,
      }));
      const retrievalMeta = {
        promptVersion: CHAT_PROMPT_VERSION,
        condensed: retrievalQuery !== question,
        semantic: ranking.semantic,
        seeds: ranking.ranked.length,
        candidates: candidates.length,
        sources: selected.sources.length,
        expandedSources: selected.sources.filter((source) => !source.primary).length,
        leftOut: selected.leftOut,
        usedTokens: selected.usedTokens,
        expandedTokens: selected.expandedTokens,
        budgetTokens: contextTokens,
        weakEvidence,
        scoped: (scope?.pathPrefix ?? '') !== '',
      };

      // The question and the answer to come are stored now and removed again if the
      // answer fails before it starts, so a failed question leaves nothing behind.
      const askedAt = new Date();
      const [questionRow, answerRow] = await db.$transaction([
        db.chatMessage.create({
          data: {
            sessionId: session.id,
            role: 'user',
            content: question,
            status: 'complete',
            createdAt: askedAt,
          },
        }),
        db.chatMessage.create({
          data: {
            sessionId: session.id,
            role: 'assistant',
            content: '',
            status: 'streaming',
            commitSha,
            retrievalMeta,
            createdAt: new Date(askedAt.getTime() + 1),
          },
        }),
      ]);

      let started = false;
      let written = '';
      /** Stores the end of the answer, whatever it was, and touches the session. */
      const finish = async (data: Prisma.ChatMessageUpdateInput) => {
        await db.$transaction([
          db.chatMessage.update({ where: { id: answerRow.id }, data }),
          db.chatSession.update({
            where: { id: session.id },
            data: {
              updatedAt: new Date(),
              ...(firstQuestion && session.title === DEFAULT_CHAT_TITLE
                ? { title: titleFromQuestion(question) }
                : {}),
            },
          }),
        ]);
      };

      try {
        const answer = await ai.stream(
          {
            role: 'fast',
            system: ANSWER_SYSTEM_INSTRUCTION,
            prompt,
            ...ANSWER_SETTINGS,
          },
          { feature: 'chat', ...context },
          {
            signal: sink.signal,
            onText: (text) => {
              if (!started) {
                started = true;
                sink.start(sourceList);
              }
              written += text;
              sink.delta(text);
            },
          },
        );

        const validated = validateCitations(answer.text, citable);
        const usage = {
          inputTokens: condenseUsage.inputTokens + (answer.inputTokens ?? estimateTokens(prompt)),
          outputTokens: condenseUsage.outputTokens + (answer.outputTokens ?? 0),
        };
        await finish({
          content: validated.content,
          status: 'complete',
          citations: validated.citations,
          grounded: validated.grounded,
          model: answer.model,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
        });
        sink.done({
          messageId: answerRow.id,
          citations: validated.citations,
          grounded: validated.grounded,
          usage,
        });
        logger.info(
          {
            repositoryId,
            sources: selected.sources.length,
            citations: validated.citations.length,
            grounded: validated.grounded,
            condensed: retrievalMeta.condensed,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
          },
          'chat question answered',
        );
      } catch (error) {
        if (!started) {
          // Nothing was sent: undo, and let the request fail as an ordinary request.
          await db.chatMessage
            .deleteMany({ where: { id: { in: [questionRow.id, answerRow.id] } } })
            .catch(() => null);
          throw aiFailure(error) ?? error;
        }
        const failure =
          aiFailure(error) ??
          new AppError('INTERNAL_ERROR', 500, 'Something went wrong while answering.');
        if (!(error instanceof AiQuotaError) && !(error instanceof AiCallError)) {
          logger.error({ err: error, repositoryId }, 'a chat answer failed');
        }
        const validated = validateCitations(written, citable);
        await finish({
          content: validated.content,
          status: 'error',
          citations: validated.citations,
          grounded: validated.grounded,
        }).catch((storeError: unknown) => {
          logger.error(
            { err: storeError, repositoryId },
            'a broken-off chat answer could not be stored',
          );
        });
        if (!sink.signal.aborted) {
          sink.error({ code: failure.code, message: failure.message });
        }
      }
    },
  };
}
