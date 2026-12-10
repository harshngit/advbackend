import { defineConfig } from 'vitest/config';
import { testEnv } from './tests/test-env.js';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    globalSetup: ['tests/global-setup.ts'],
    setupFiles: ['tests/setup.ts'],
    env: testEnv,
    // Integration tests share one Postgres/Redis; run files sequentially to keep them deterministic.
    pool: 'forks',
    fileParallelism: false,
    testTimeout: 15_000,
    hookTimeout: 30_000,
  },
});
