import express, { type Express } from 'express';
import { pino } from 'pino';
import { inject } from 'vitest';
import { createApp } from '../src/app.js';
import { parseEnv, type Env } from '../src/config/env.js';
import { createDb, type Db } from '../src/lib/db.js';
import type { Logger } from '../src/lib/logger.js';
import { createRedis, waitForRedis, type Redis } from '../src/lib/redis.js';
import { errorHandler, notFoundHandler } from '../src/middleware/error.js';
import { requestId } from '../src/middleware/requestId.js';
import {
  FAKE_APP_PRIVATE_KEY,
  FAKE_APP_SLUG,
  FAKE_CLIENT_ID,
  FAKE_CLIENT_SECRET,
} from './fakeGithub.js';

/** A fixed, obviously fake AES-256 key for tests (32 bytes of 0x2a). */
export const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 0x2a).toString('base64');

/** Headers the CSRF check requires on state-changing requests from the web app. */
export const CSRF_HEADERS = {
  'X-Requested-With': 'codeatlas',
  Origin: 'http://localhost:5173',
} as const;

export interface TestContext {
  env: Env;
  logger: Logger;
  db: Db;
  redis: Redis;
  app: Express;
  /** Closes the database and Redis connections. Call in `afterAll`. */
  close: () => Promise<void>;
}

/** Environment for tests: the real schema, pointed at the test database and Redis database. */
export function testEnv(overrides: Record<string, string> = {}): Env {
  return parseEnv({
    NODE_ENV: 'test',
    WEB_ORIGIN: 'http://localhost:5173',
    LOG_LEVEL: 'silent',
    DATABASE_URL: inject('databaseUrl'),
    REDIS_URL: inject('redisUrl'),
    GITHUB_APP_CLIENT_ID: FAKE_CLIENT_ID,
    GITHUB_APP_CLIENT_SECRET: FAKE_CLIENT_SECRET,
    GITHUB_APP_SLUG: FAKE_APP_SLUG,
    GITHUB_APP_PRIVATE_KEY: FAKE_APP_PRIVATE_KEY,
    TOKEN_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    ...overrides,
  });
}

/** Calls to GitHub fail loudly unless a test supplies a fake. */
const noGithub: typeof fetch = () =>
  Promise.reject(new Error('This test made a GitHub request without providing a fake'));

export interface TestContextOptions {
  /** Stand-in for GitHub; see `createFakeGithub`. */
  fetch?: typeof fetch;
  /** Replaces the silent logger, for tests that inspect what is logged. */
  logger?: Logger;
}

/** Builds the real application wired to the test database and Redis. */
export async function createTestContext(options: TestContextOptions = {}): Promise<TestContext> {
  const env = testEnv();
  const logger = options.logger ?? pino({ level: 'silent' });
  const db = createDb(env.DATABASE_URL);
  const redis = createRedis(env.REDIS_URL, logger);
  await waitForRedis(redis);

  return {
    env,
    logger,
    db,
    redis,
    app: createApp({ env, logger, db, redis, fetch: options.fetch ?? noGithub }),
    close: async () => {
      await db.$disconnect();
      await redis.quit();
    },
  };
}

/**
 * Builds a minimal app around routes defined by a test, using the real request-ID,
 * not-found and error middleware. For testing one middleware in isolation.
 */
export function createBareApp(configure: (app: Express) => void, logger?: Logger): Express {
  const app = express();
  app.use(requestId);
  configure(app);
  app.use(notFoundHandler);
  app.use(errorHandler(logger ?? pino({ level: 'silent' })));
  return app;
}

/** Empties every application table. Refuses to run against anything but a test database. */
export async function resetDatabase(db: Db): Promise<void> {
  const [current] = await db.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
  if (!current?.name.endsWith('_test')) {
    throw new Error(
      `Refusing to truncate database "${current?.name ?? 'unknown'}": not a test database.`,
    );
  }

  const tables = await db.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
  `;
  if (tables.length === 0) {
    return;
  }

  const names = tables.map(({ tablename }) => `"${tablename.replaceAll('"', '""')}"`).join(', ');
  await db.$executeRawUnsafe(`TRUNCATE TABLE ${names} RESTART IDENTITY CASCADE`);
}

/** Clears the test Redis database. Refuses to run against database 0 (development data). */
export async function resetRedis(redis: Redis): Promise<void> {
  if (!redis.options.db) {
    throw new Error('Refusing to flush Redis database 0: tests must use a separate database.');
  }
  await redis.flushdb();
}
