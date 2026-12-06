import { existsSync } from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'prisma/config';

// The Prisma CLI does not load .env files itself. Load the project-root file when it
// exists; variables already set in the environment (CI, the test harness) take precedence.
const rootEnvFile = path.resolve(import.meta.dirname, '../../.env');
if (existsSync(rootEnvFile)) {
  process.loadEnvFile(rootEnvFile);
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    // Left undefined when unset so `prisma generate` works without a database.
    url: process.env['DATABASE_URL'],
  },
});
