import {
  chatMessageBodySchema,
  chatSessionsQuerySchema,
  createChatSessionBodySchema,
  renameChatSessionBodySchema,
  type ChatSessionDetailResponse,
  type ChatSessionResponse,
  type ChatSessionsResponse,
} from '@codeatlas/shared';
import { Router, type Response } from 'express';
import { z } from 'zod';
import { notFound } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { Redis } from '../../lib/redis.js';
import { requireAuth } from '../../middleware/auth.js';
import { rateLimit } from '../../middleware/rateLimit.js';
import {
  loadedRepository,
  type RequireRepositoryAccess,
} from '../../middleware/repositoryAccess.js';
import { validate } from '../../middleware/validate.js';
import type { AnswerSink, ChatService } from './service.js';

/** A question costs calls to the AI service: ten a minute for each user. */
const CHAT_MESSAGE_RATE_LIMIT = { name: 'chat-message', limit: 10, windowMs: 60_000 } as const;

const sessionParamsSchema = z.strictObject({ repositoryId: z.uuid(), sessionId: z.uuid() });

function sessionNotFound() {
  return notFound('Chat session not found');
}

/**
 * Writes an answer as server-sent events. Nothing goes out before `start`: until then the
 * request can still fail with an ordinary JSON error. Each event's data is one line of JSON.
 */
function eventStream(res: Response, signal: AbortSignal): AnswerSink {
  const send = (event: string, data: unknown) => {
    if (!res.writableEnded && !signal.aborted) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };
  return {
    signal,
    start(sources) {
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Connection', 'keep-alive');
      // Proxies that buffer would hold the answer back until it is complete.
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();
      send('sources', sources);
    },
    delta(text) {
      send('delta', { text });
    },
    done(event) {
      send('done', event);
      res.end();
    },
    error(event) {
      send('error', event);
      res.end();
    },
  };
}

export interface ChatRouterDependencies {
  chat: ChatService;
  requireRepositoryAccess: RequireRepositoryAccess;
  redis: Redis;
  logger: Logger;
}

/** The chat sessions of a repository, and asking a question in one (`API_SPECIFICATION.md` §6.9). */
export function createChatRouter(deps: ChatRouterDependencies): Router {
  const { chat, requireRepositoryAccess, redis, logger } = deps;
  const router = Router();

  router.use(requireAuth);

  const messageLimiter = rateLimit({
    redis,
    logger,
    ...CHAT_MESSAGE_RATE_LIMIT,
    key: (_req, res) => `user:${res.locals.session?.userId ?? 'unknown'}`,
  });

  router.get(
    '/:repositoryId/chat/sessions',
    requireRepositoryAccess(),
    validate({ query: chatSessionsQuerySchema }, async ({ query }, _req, res) => {
      const repository = loadedRepository(res);
      const { sessions, nextCursor } = await chat.listSessions(
        repository,
        repository.userId,
        query,
      );
      const response: ChatSessionsResponse = { data: sessions, meta: { nextCursor } };
      res.json(response);
    }),
  );

  router.post(
    '/:repositoryId/chat/sessions',
    requireRepositoryAccess(),
    validate({ body: createChatSessionBodySchema }, async ({ body }, _req, res) => {
      const repository = loadedRepository(res);
      const response: ChatSessionResponse = {
        data: await chat.createSession(repository, repository.userId, body),
      };
      res.status(201).json(response);
    }),
  );

  router.get(
    '/:repositoryId/chat/sessions/:sessionId',
    requireRepositoryAccess(),
    validate({ params: sessionParamsSchema }, async ({ params }, _req, res) => {
      const repository = loadedRepository(res);
      const session = await chat.getSession(repository, repository.userId, params.sessionId);
      if (session === null) {
        throw sessionNotFound();
      }
      const response: ChatSessionDetailResponse = { data: session };
      res.json(response);
    }),
  );

  router.patch(
    '/:repositoryId/chat/sessions/:sessionId',
    requireRepositoryAccess(),
    validate(
      { params: sessionParamsSchema, body: renameChatSessionBodySchema },
      async ({ params, body }, _req, res) => {
        const repository = loadedRepository(res);
        const session = await chat.renameSession(
          repository,
          repository.userId,
          params.sessionId,
          body.title,
        );
        if (session === null) {
          throw sessionNotFound();
        }
        const response: ChatSessionResponse = { data: session };
        res.json(response);
      },
    ),
  );

  router.delete(
    '/:repositoryId/chat/sessions/:sessionId',
    requireRepositoryAccess(),
    validate({ params: sessionParamsSchema }, async ({ params }, _req, res) => {
      const repository = loadedRepository(res);
      if (!(await chat.deleteSession(repository, repository.userId, params.sessionId))) {
        throw sessionNotFound();
      }
      res.status(204).end();
    }),
  );

  router.post(
    '/:repositoryId/chat/sessions/:sessionId/messages',
    requireRepositoryAccess(),
    messageLimiter,
    validate(
      { params: sessionParamsSchema, body: chatMessageBodySchema },
      async ({ params, body }, _req, res) => {
        const repository = loadedRepository(res);
        // A client that goes away stops the answer, and with it the call to the AI service.
        const controller = new AbortController();
        res.on('close', () => {
          if (!res.writableFinished) {
            controller.abort();
          }
        });
        await chat.ask(
          repository,
          repository.userId,
          params.sessionId,
          body,
          eventStream(res, controller.signal),
        );
      },
    ),
  );

  return router;
}
