import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

const projectRoot = path.resolve(import.meta.dirname, '../..');

export default defineConfig(({ mode }) => {
  // Read the API port from the project-root .env. Nothing from it is exposed to the browser:
  // only variables prefixed with VITE_ ever reach client code, and none are defined.
  const rootEnv = loadEnv(mode, projectRoot, '');
  const apiPort = rootEnv.PORT ?? '3001';

  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: 5173,
      // WEB_ORIGIN on the API must match this port, so fail instead of picking another one.
      strictPort: true,
      proxy: {
        '/api': {
          target: `http://localhost:${apiPort}`,
          changeOrigin: false,
        },
      },
    },
    test: {
      environment: 'jsdom',
      include: ['src/**/*.test.{ts,tsx}'],
      setupFiles: ['./src/test/setup.ts'],
    },
  };
});
