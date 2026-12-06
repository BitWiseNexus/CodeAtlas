import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Creates and migrates the test database once per run.
    globalSetup: ['./test/globalSetup.ts'],
    // Integration tests share one database and one Redis database, so test files run
    // one after another.
    fileParallelism: false,
  },
});
