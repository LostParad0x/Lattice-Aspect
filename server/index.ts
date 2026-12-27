import path from 'node:path';
import { startServer } from './start.js';

/**
 * CLI flags (all optional):
 *   --data <dir>   operational data folder (default: <repo>/data, or AGENTIC_OS_DATA)
 *   --root <dir>   extra readable root, repeatable (default roots: repo, data, vault, project folders)
 *   --port <n>     service port (default 4871)
 *   --dev-client   the dev page on 4870 (npm run dev) is one of this service's pages (config.ts devClient)
 */
function parseArgs(argv: string[]): void {
  const roots: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dev-client') {
      process.env.AGENTIC_OS_DEV_CLIENT = '1';
      continue;
    }
    const v = argv[i + 1];
    if (!v) continue;
    if (a === '--data') {
      process.env.AGENTIC_OS_DATA = path.resolve(v);
      i++;
    } else if (a === '--root') {
      roots.push(path.resolve(v));
      i++;
    } else if (a === '--port') {
      process.env.AGENTIC_OS_PORT = v;
      i++;
    }
  }
  if (roots.length) process.env.AGENTIC_OS_ROOTS = [process.env.AGENTIC_OS_ROOTS, ...roots].filter(Boolean).join(path.delimiter);
}

parseArgs(process.argv.slice(2));
const server = await startServer();
const { config } = server;
console.log(`[agentic-os] service listening on ${server.url} (loopback only)`);
console.log(`[agentic-os] data: ${config.dataDir}`);
console.log(`[agentic-os] vault: ${config.vaultPath ?? 'not available'} (read-only)`);
console.log(`[agentic-os] roots: ${config.roots.join(' | ')}`);
// the link carries this start's entry code: a tab opened from it holds the page key; from the bare address it can read and
// change nothing (security review H2, 2026-11-10)
console.log(server.servingClient ? `[agentic-os] open ${server.url}${server.entryPath}` : `[agentic-os] no client build found; run "npm run dev" (then open http://127.0.0.1:${config.clientDevPort}${server.entryPath}) or "npm run build"`);

const shutdown = async () => {
  try {
    await server.stop();
    process.exit(0);
  } catch (err) {
    console.error('[agentic-os] shutdown incomplete:', (err as Error).message);
    process.exitCode = 1;
  }
};
const restartDetach = async () => {
  try {
    await server.restartDetach();
    process.exit(0);
  } catch (err) {
    console.error('[agentic-os] restart-detach incomplete:', (err as Error).message);
    process.exitCode = 1;
  }
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// Parent-owned CLI test/dev processes can request graceful shutdown on Windows, where SIGTERM is forceful.
// 'agentic-os:restart-detach' detaches persistent native hosts for an immediate service restart; full Quit stays on stop().
process.on('message', (message) => {
  if (message === 'agentic-os:stop') void shutdown();
  else if (message === 'agentic-os:restart-detach') void restartDetach();
});
