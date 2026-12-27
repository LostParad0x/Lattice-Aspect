import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The relay service is its own package, so its tests run with this config and not the app's (which reads server/,
// shared/, client/ and desktop/ only). From the repository root:
//   npx vitest run --config services/collab-relay/vitest.config.ts --maxWorkers=2
const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: here,
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // every test sets its own shorter limit; this is the ceiling for anything that forgets
    testTimeout: 20000,
    hookTimeout: 20000,
    // each file runs in a worker process of its own and at most two at once, so the per-file caps the test files state
    // (five libp2p nodes, two HTTP servers) add up to at most twice that on the machine
    pool: 'forks',
    maxWorkers: 2,
  },
});
