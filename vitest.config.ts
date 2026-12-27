import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@shared': path.resolve(here, 'shared'),
    },
  },
  test: {
    include: ['server/**/*.test.ts', 'shared/**/*.test.ts', 'client/src/**/*.test.ts', 'desktop/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20000,
    // Flush onTaskUpdate RPC ACKs between tests so synchronous spawnSync test chains never starve libuv poll past birpc's 60 s timeout.
    runner: path.resolve(here, 'scripts/vitest-rpc-runner.mjs'),
    // each test file gets its own TEMP, removed when the file ends (server/__tests__/temp-sandbox.ts)
    setupFiles: ['server/__tests__/temp-sandbox.ts'],
  },
});
