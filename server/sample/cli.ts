import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { readSample, seedSample } from './seed.js';

/**
 * The sample setup at the command line (upgrade plan 5.3; docs/SAMPLE-SETUP.md), run by scripts/seed-sample.mjs:
 *
 *   seed  <empty folder>                                  writes the sample (server/sample/seed.ts)
 *   serve <sample folder> [--port <n>] [--minutes <m>]    a stand-in service on it, for looking at screens
 *
 * The stand-in is the real service from this checkout, on 127.0.0.1 and a free port (never 4871), reading only the
 * sample: its data folder, vault and session stores, with no AI tool to find (every program name is a stand-in), no model
 * server and nothing started by itself. It serves this checkout's dist/ when there is one. It stops by itself after
 * --minutes (60 by default, at most 480), or on Ctrl+C.
 */

const [command, folder, ...rest] = process.argv.slice(2);
const flag = (name: string) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

async function serve(dir: string): Promise<void> {
  const sample = readSample(dir);
  const port = flag('--port') ? Number(flag('--port')) : await freePort();
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 4871) throw new Error('Choose a port from 1024 to 65535 other than 4871, which is the owner’s app.');
  const minutes = Math.min(480, Math.max(1, Number(flag('--minutes') ?? 60) || 60));
  // the session stores, worktrees and attachments are the sample's, never this PC's
  Object.assign(process.env, sample.env);
  const { loadConfig } = await import('../config.js');
  const { startServer } = await import('../start.js');
  const config = loadConfig({ repoRoot: sample.root, dataDir: sample.data, indexesDir: sample.indexes, vaultPath: sample.vault, roots: [sample.root], port,
    providers: { claudeBinary: 'sample-no-cli-claude', codexBinary: 'sample-no-cli-codex', antigravityBinary: 'sample-no-cli-agy', grokBinary: 'sample-no-cli-grok', cursorBinary: 'sample-no-cli-cursor', hermesBinary: 'sample-no-cli-hermes', allowManagedSessions: true },
    local: { strataUrl: 'http://127.0.0.1:9', keyEnv: 'AOS_SAMPLE_NO_KEY', configured: false } } as Parameters<typeof loadConfig>[0]);
  const service = await startServer({ config, seedReal: false, discoverVault: false });
  const stop = (why: string) => { console.log(`[sample] stopping: ${why}`); void service.stop().then(() => process.exit(0), () => process.exit(1)); };
  const timer = setTimeout(() => stop(`the ${minutes}-minute limit`), minutes * 60_000);
  timer.unref?.();
  process.on('SIGINT', () => stop('Ctrl+C'));
  process.on('SIGTERM', () => stop('asked to stop'));
  const ready = { url: service.url, open: service.servingClient ? `${service.url}${service.entryPath}` : undefined, pid: process.pid, root: sample.root, stopsAt: new Date(Date.now() + minutes * 60_000).toISOString() };
  fs.writeFileSync(path.join(sample.root, 'stand-in.json'), `${JSON.stringify(ready, null, 2)}\n`);
  console.log(service.servingClient ? `[sample] open ${ready.open}` : `[sample] serving ${service.url} with no client build in this checkout: build one here first (docs/SAMPLE-SETUP.md).`);
  console.log(`[sample] stops by itself at ${ready.stopsAt}; Ctrl+C stops it sooner.`);
}

async function main(): Promise<void> {
  if (command === 'seed' && folder) {
    const m = await seedSample(folder);
    console.log(`Sample written to ${m.root}: ${m.projects.length} projects, the team ${m.team.name} (${m.team.members.length} agents), ${m.sessions.length} sessions.`);
    console.log(`Start a stand-in on it: node scripts/seed-sample.mjs --serve "${m.root}"`);
    process.exit(0);
  }
  if (command === 'serve' && folder) return serve(folder);
  console.error('Usage: node scripts/seed-sample.mjs <empty folder>, or node scripts/seed-sample.mjs --serve <sample folder> [--port <n>] [--minutes <m>]. Nothing was done.');
  process.exit(2);
}

main().catch((error: Error) => { console.error(`[sample] ${error.message}`); process.exit(1); });
