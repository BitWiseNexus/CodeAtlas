import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { TestProject } from 'vitest/node';
import { createDb } from '../src/lib/db.js';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
    redisUrl: string;
  }
}

const TEST_DATABASE = 'codeatlas_test';
/** Redis logical database reserved for tests, so development data in database 0 is untouched. */
const TEST_REDIS_DATABASE = '1';

const apiRoot = path.resolve(import.meta.dirname, '..');
const rootEnvFile = path.resolve(apiRoot, '../../.env');

function requireVariable(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is not set. Integration tests need PostgreSQL and Redis: ` +
        'copy .env.example to .env and run "docker compose up -d --wait".',
    );
  }
  return value;
}

function withPath(url: string, pathname: string): string {
  const parsed = new URL(url);
  parsed.pathname = pathname;
  return parsed.toString();
}

/**
 * Runs once before all test files: recreates the test database from scratch, applies every
 * migration to it, and hands the connection strings to the tests.
 */
export default async function setup(project: TestProject): Promise<void> {
  if (existsSync(rootEnvFile)) {
    process.loadEnvFile(rootEnvFile);
  }

  const baseDatabaseUrl = requireVariable('DATABASE_URL');
  const baseRedisUrl = requireVariable('REDIS_URL');

  const databaseUrl = withPath(baseDatabaseUrl, `/${TEST_DATABASE}`);
  const redisUrl = withPath(baseRedisUrl, `/${TEST_REDIS_DATABASE}`);

  // Connect to the maintenance database to drop and recreate the test database.
  const admin = createDb(withPath(baseDatabaseUrl, '/postgres'));
  try {
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${TEST_DATABASE}" WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE "${TEST_DATABASE}"`);
  } catch (error) {
    throw new Error(
      'Could not prepare the test database. Is PostgreSQL running ' +
        '("docker compose up -d --wait") and does DATABASE_URL match it?',
      { cause: error },
    );
  } finally {
    await admin.$disconnect();
  }

  // Run the real migration files, exactly as a deployment would.
  const prismaCli = createRequire(import.meta.url).resolve('prisma/build/index.js');
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    cwd: apiRoot,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'pipe',
  });

  project.provide('databaseUrl', databaseUrl);
  project.provide('redisUrl', redisUrl);
}
