import express, { type Express, type RequestHandler } from 'express';
import { createAiFromEnv } from './ai/index.js';
import type { AiProvider } from './ai/types.js';
import type { Env } from './config/env.js';
import type { AnalysisQueue, IndexQueue } from './jobs/queues.js';
import { tokenCipherFromEnv } from './lib/crypto.js';
import type { Db } from './lib/db.js';
import type { Logger } from './lib/logger.js';
import type { Redis } from './lib/redis.js';
import { createSessionStore } from './lib/session.js';
import { loadSession } from './middleware/auth.js';
import { csrfProtection } from './middleware/csrf.js';
import { errorHandler, notFoundHandler } from './middleware/error.js';
import { rateLimit } from './middleware/rateLimit.js';
import { createRequireRepositoryAccess } from './middleware/repositoryAccess.js';
import { requestId } from './middleware/requestId.js';
import { securityMiddleware } from './middleware/security.js';
import { createImpactService } from './modules/analysis/impact.js';
import { createAnalysisRouter } from './modules/analysis/routes.js';
import { createAnalysisService } from './modules/analysis/service.js';
import { createAuthRouter } from './modules/auth/routes.js';
import { createAuthService } from './modules/auth/service.js';
import { createGithubModule } from './modules/github/index.js';
import { createGithubRouter } from './modules/github/routes.js';
import { createChatRouter } from './modules/chat/routes.js';
import { createChatService } from './modules/chat/service.js';
import { createGraphRouter } from './modules/graph/routes.js';
import { createGraphService } from './modules/graph/service.js';
import { createGithubDiscoveryService } from './modules/github/service.js';
import { createHealthRouter } from './modules/health/routes.js';
import { createIndexingRouter } from './modules/indexing/routes.js';
import { createIndexingService } from './modules/indexing/service.js';
import { createCodeRouter } from './modules/parsing/routes.js';
import { createCodeService } from './modules/parsing/service.js';
import { createRepositoriesRouter } from './modules/repositories/routes.js';
import { createRepositoriesService } from './modules/repositories/service.js';
import { createSearchRouter } from './modules/search/routes.js';
import { createSearchService } from './modules/search/service.js';
import { createUsageRouter } from './modules/usage/routes.js';
import { createWebhookRouter } from './modules/webhooks/routes.js';
import { createWebhookService } from './modules/webhooks/service.js';

export interface AppDependencies {
  env: Env;
  logger: Logger;
  db: Db;
  redis: Redis;
  /** Where index runs are handed to the worker process. */
  indexQueue: IndexQueue;
  /** Where analysis runs are handed to the worker process. */
  analysisQueue: AnalysisQueue;
  /** Used for every call to GitHub. Tests replace it with a fake; defaults to the global. */
  fetch?: typeof fetch;
  /**
   * Stands in for the AI service. Tests pass a fake; otherwise the Gemini API is used
   * when `GEMINI_API_KEY` is set, and nothing when it is not.
   */
  aiProvider?: AiProvider;
}

/** Baseline limit for every API route except the health probes. */
const GLOBAL_RATE_LIMIT = { name: 'global', limit: 300, windowMs: 60_000 } as const;

/** Largest JSON request body the API accepts. */
const JSON_BODY_LIMIT = '100kb';

/** Logs one line per completed request. Bodies and headers are never logged. */
function requestLogger(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const startedAt = performance.now();
    // Captured now: routers rewrite `req.url` while handling, and the query string
    // is deliberately left out because it can carry sensitive values.
    const path = req.path;
    res.on('finish', () => {
      logger.info(
        {
          requestId: res.locals.requestId,
          method: req.method,
          path,
          status: res.statusCode,
          durationMs: Math.round(performance.now() - startedAt),
        },
        'request completed',
      );
    });
    next();
  };
}

/**
 * Builds the Express application without starting a server, so tests can drive it
 * directly with Supertest.
 *
 * Express 5 forwards errors thrown by async handlers to the error middleware itself,
 * so routes need no wrapper.
 */
export function createApp(deps: AppDependencies): Express {
  const { env, logger, db, redis } = deps;

  const sessions = createSessionStore(redis);
  const github = createGithubModule({
    env,
    db,
    redis,
    logger,
    cipher: tokenCipherFromEnv(env),
    fetch: deps.fetch ?? globalThis.fetch,
  });
  const auth = createAuthService({ env, db, redis, logger, github });
  const indexing = createIndexingService({ db, logger, queue: deps.indexQueue, github });
  const webhooks = createWebhookService({ db, logger, indexing });
  const repositories = createRepositoriesService({ db, logger, github, indexing });
  const code = createCodeService({ db });
  const graph = createGraphService({ db });
  // `null` without a key: search then works by words and names only.
  const ai = createAiFromEnv({
    env,
    db,
    redis,
    logger,
    ...(deps.aiProvider === undefined ? {} : { provider: deps.aiProvider }),
  });
  const search = createSearchService({ db, redis, logger, ai });
  const chat = createChatService({ db, redis, logger, ai, search, code });
  const analysis = createAnalysisService({
    db,
    logger,
    queue: deps.analysisQueue,
    verifyAccess: (repository) => indexing.verifyAccess(repository),
  });
  const impact = createImpactService({ db, logger, ai, graph });
  const discovery = createGithubDiscoveryService({
    github,
    findConnected: (userId, reported) => repositories.findConnected(userId, reported),
  });
  // The one ownership check shared by every route with a repository ID in its path.
  const requireRepositoryAccess = createRequireRepositoryAccess({
    findOwned: (userId, repositoryId) => repositories.findOwned(userId, repositoryId),
  });

  const app = express();
  app.disable('x-powered-by');

  app.use(requestId);
  app.use(requestLogger(logger));
  app.use(securityMiddleware(env));

  const api = express.Router();

  // Health probes come before the rate limiter and body parser: they must keep answering
  // when Redis is down and are called frequently by monitoring.
  api.use('/health', createHealthRouter({ db, redis }));

  // GitHub's deliveries carry no session, cookie or CSRF header and come from GitHub's
  // addresses: they are authenticated by their signature over the raw body, which the
  // router reads itself before anything else.
  api.use(
    '/webhooks',
    (_req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    },
    createWebhookRouter({ secret: env.GITHUB_WEBHOOK_SECRET, webhooks }),
  );

  // The session is looked up before rate limiting so signed-in users are counted
  // individually; anonymous requests are counted by address.
  api.use(loadSession(sessions, env));
  api.use(
    rateLimit({
      redis,
      logger,
      ...GLOBAL_RATE_LIMIT,
      key: (req, res) =>
        res.locals.session ? `user:${res.locals.session.userId}` : `ip:${req.ip ?? 'unknown'}`,
    }),
  );
  // Every state-changing request is checked, before its body is even parsed.
  api.use(csrfProtection(env));
  api.use(express.json({ limit: JSON_BODY_LIMIT }));

  // Everything below is specific to the signed-in user; no cache may keep a copy.
  api.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  api.use('/auth', createAuthRouter({ env, logger, redis, sessions, auth }));
  api.use('/github', createGithubRouter({ discovery }));
  api.use('/usage', createUsageRouter({ ai }));
  api.use('/repositories', createRepositoriesRouter({ repositories, requireRepositoryAccess }));
  api.use(
    '/repositories',
    createIndexingRouter({ indexing, requireRepositoryAccess, redis, logger }),
  );
  api.use('/repositories', createCodeRouter({ code, requireRepositoryAccess }));
  api.use('/repositories', createGraphRouter({ graph, requireRepositoryAccess }));
  api.use('/repositories', createSearchRouter({ search, requireRepositoryAccess, redis, logger }));
  api.use('/repositories', createChatRouter({ chat, requireRepositoryAccess, redis, logger }));
  api.use(
    '/repositories',
    createAnalysisRouter({ analysis, impact, requireRepositoryAccess, redis, logger }),
  );

  app.use('/api/v1', api);

  app.use(notFoundHandler);
  app.use(errorHandler(logger));

  return app;
}
