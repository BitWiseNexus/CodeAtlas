import {
  githubInstallationsResponseSchema,
  repositoryResponseSchema,
  type Repository,
} from '@codeatlas/shared';
import { createAiFromEnv, type Ai } from '../src/ai/index.js';
import { tokenCipherFromEnv } from '../src/lib/crypto.js';
import type { Logger } from '../src/lib/logger.js';
import { createGithubModule, type GithubModule } from '../src/modules/github/index.js';
import type { ArchiveLimits } from '../src/modules/indexing/archive.js';
import {
  createIndexOrchestrator,
  type EmbeddingHandOff,
  type IndexOrchestrator,
} from '../src/modules/indexing/orchestrator.js';
import { CSRF_HEADERS, testEnv, type TestContext } from './context.js';
import type { FakeAiProvider } from './fakeAi.js';
import type { FakeGithub, FakeInstallation } from './fakeGithub.js';
import type { signIn } from './signIn.js';

export const REPOSITORIES = '/api/v1/repositories';
const INSTALLATIONS = '/api/v1/github/installations';

export type Agent = Awaited<ReturnType<typeof signIn>>['agent'];

/** Limits small enough for tests to reach. */
export const TEST_LIMITS: ArchiveLimits = {
  maxFileBytes: 10_000,
  maxFiles: 100,
  maxArchiveBytes: 1_000_000,
};

/** The CodeAtlas ID of an installation, as the signed-in user sees it. */
export async function installationIdFor(agent: Agent, target: FakeInstallation): Promise<string> {
  const response = await agent.get(INSTALLATIONS);
  const { data } = githubInstallationsResponseSchema.parse(response.body);
  const found = data.installations.find((item) => item.githubInstallationId === target.id);
  if (!found) {
    throw new Error('Installation is not visible to this user');
  }
  return found.id;
}

/**
 * Connects a repository through the API, which also queues its first index run. Returns
 * the repository as the API reported it.
 */
export async function connectRepository(
  agent: Agent,
  body: Record<string, unknown>,
): Promise<Repository> {
  const response = await agent.post(REPOSITORIES).set(CSRF_HEADERS).send(body);
  if (response.status !== 201) {
    throw new Error(`Connect failed (HTTP ${String(response.status)}): ${response.text}`);
  }
  return repositoryResponseSchema.parse(response.body).data;
}

/** The GitHub module as the worker process builds it, talking to the fake GitHub. */
export function createWorkerGithub(
  ctx: TestContext,
  github: FakeGithub,
  logger: Logger = ctx.logger,
): GithubModule {
  return createGithubModule({
    env: ctx.env,
    db: ctx.db,
    redis: ctx.redis,
    logger,
    cipher: tokenCipherFromEnv(ctx.env),
    fetch: (...args) => github.fetch(...args),
  });
}

/** The orchestrator as the worker process builds it, with test limits and a temp root of the test's own. */
export function createTestOrchestrator(
  ctx: TestContext,
  github: FakeGithub,
  options: {
    tempRoot: string;
    limits?: Partial<ArchiveLimits>;
    maxChunks?: number;
    logger?: Logger;
    /** Replaces the module's way of opening a repository, to interfere with a run. */
    getRepositorySource?: GithubModule['getRepositorySource'];
    /** Where runs with chunks to embed are handed to. Without it nothing is embedded. */
    embedding?: EmbeddingHandOff;
  },
): IndexOrchestrator {
  const logger = options.logger ?? ctx.logger;
  const module = createWorkerGithub(ctx, github, logger);
  return createIndexOrchestrator({
    db: ctx.db,
    logger,
    github: {
      getRepositorySource:
        options.getRepositorySource ?? ((target) => module.getRepositorySource(target)),
    },
    limits: { ...TEST_LIMITS, ...options.limits },
    ...(options.maxChunks === undefined ? {} : { maxChunks: options.maxChunks }),
    ...(options.embedding === undefined ? {} : { embedding: options.embedding }),
    tempRoot: options.tempRoot,
  });
}

/**
 * The AI client as the worker process builds it, talking to a fake service. It counts
 * against the same budget in Redis as the application's own client. `env` sets limits a
 * test wants to reach.
 */
export function createTestAi(
  ctx: TestContext,
  provider: FakeAiProvider,
  options: { env?: Record<string, string>; logger?: Logger } = {},
): Ai {
  const ai = createAiFromEnv({
    env: testEnv(options.env),
    db: ctx.db,
    redis: ctx.redis,
    logger: options.logger ?? ctx.logger,
    provider,
    retryDelayMs: 1,
  });
  if (ai === null) {
    throw new Error('A provider was given, so there is a client');
  }
  return ai;
}
