import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { startServer } from '../start.js';
import * as serviceApp from '../app.js';
import * as processHosts from '../process/host.js';
import { createContext, type AppContext } from '../app.js';
import { JsonRpcProcess } from '../agents/managed/json-rpc.js';
import { runtimeJobs } from '../agents/managed/runtime-job.js';
import { lockDataFolder } from '../lib/data-lock.js';
import { ProcessScope } from '../lib/process-scope.js';
import { probeService } from '../lib/service-status.js';
import { runCli, resolveBinary } from '../providers/common.js';
import { TurnRunner } from '../agents/runner.js';
import { FAKE_DAEMON } from './fake-daemon.js';
import { fakeShim, pageCookieOf, testConfig, tmpDir, waitFor } from './helpers.js';

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('service lifetime', () => {
  it('warms the job broker while constructing the context and releases it if startup fails', async () => {
    const { config } = testConfig();
    config.port = await freePort();
    const calls: string[] = [];
    const warm = vi.spyOn(runtimeJobs, 'warm').mockImplementation(async () => { calls.push('warm'); return true; });
    const stop = vi.spyOn(runtimeJobs, 'stop').mockImplementation(() => { calls.push('stop'); });
    try {
      await expect(startServer({ config, contextFactory: () => { calls.push('context'); throw new Error('context failed'); } })).rejects.toThrow('context failed');
      expect(calls).toEqual(['warm', 'context', 'stop']);
      expect((await probeService(config.port)).kind).toBe('free');
      const release = await lockDataFolder(config.dataDir, () => {});
      await release();
    } finally {
      warm.mockRestore();
      stop.mockRestore();
    }
  });

  it.runIf(process.platform === 'win32')('answers early requests while preparing the process host and closes it on startup failure', async () => {
    const { config } = testConfig();
    config.port = await freePort();
    let reply: Response | undefined;
    const shutdown = vi.fn(async () => {});
    const warm = vi.spyOn(runtimeJobs, 'warm').mockResolvedValue(true);
    const prepare = vi.spyOn(processHosts, 'prepareWindowsProcessHost').mockImplementationOnce(async () => {
      reply = await fetch(`http://127.0.0.1:${config.port}/api/health`, { signal: AbortSignal.timeout(4000) });
      await reply.text();
      return { shutdown } as unknown as processHosts.ProcessHost;
    });
    const create = vi.spyOn(serviceApp, 'createContext').mockImplementationOnce(() => { throw new Error('fixture context failed'); });
    try {
      await expect(startServer({ config, nativeHostFlags: { processHost: true } })).rejects.toThrow('fixture context failed');
      expect(reply?.status).toBe(503);
      expect(reply?.headers.get('connection')).toBe('close');
      expect(shutdown).toHaveBeenCalledTimes(1);
      expect((await probeService(config.port)).kind).toBe('free');
    } finally {
      create.mockRestore();
      prepare.mockRestore();
      warm.mockRestore();
    }
  });

  it('does not wait for the HTTP grace timer when a browser connection has no complete request', async () => {
    const { config } = testConfig();
    config.port = await freePort();
    const service = await startServer({ config, seedReal: false });
    const client = net.connect(config.port, '127.0.0.1');
    const received = Promise.withResolvers<void>();
    client.on('error', () => received.resolve());
    client.on('close', () => received.resolve());
    const forced = vi.spyOn(http.Server.prototype, 'closeAllConnections');
    try {
      await new Promise<void>((ok, fail) => {
        client.once('error', fail);
        client.once('connect', () => client.write('GET /api/health HTTP/1.1\r\n', () => ok()));
      });
      // A second, complete request confirms that the listener has processed the connection.
      expect((await probeService(config.port)).kind).toBe('agentic-os');
      await service.stop();
      await received.promise;
      expect(forced).not.toHaveBeenCalled();
    } finally { forced.mockRestore(); client.destroy(); await service.stop(); }
  });

  it('releases the layout listener and prevents a page reconnect from reopening a stream during Quit', async () => {
    const { config } = testConfig();
    config.port = await freePort();
    let ctx!: AppContext;
    const service = await startServer({ config, seedReal: false, contextFactory: (cfg, options) => (ctx = createContext(cfg, options)) });
    const release = Promise.withResolvers<void>(), draining = Promise.withResolvers<void>();
    const stopRooms = ctx.rooms.stop.bind(ctx.rooms);
    vi.spyOn(ctx.rooms, 'stop').mockImplementation(async () => {
      draining.resolve();
      await release.promise;
      return stopRooms();
    });
    const poll = ctx.agentNavigation.listen('page', new AbortController().signal);
    const quit = service.stop();
    try {
      await draining.promise;
      expect(await poll).toBeNull();
      const headers = { cookie: pageCookieOf(ctx) };
      const stream = await fetch(service.url + '/api/live?th=1', { headers });
      await stream.body?.cancel();
      expect(stream.status).toBe(503);
      const status = await fetch(service.url + '/api/health', { headers });
      await status.body?.cancel();
      expect(status.ok).toBe(true);
    } finally {
      release.resolve();
      await quit;
    }
  });

  it('starts on loopback, refuses another writer even on a different port, then awaits stop and can restart', async () => {
    const { config } = testConfig();
    config.port = await freePort();
    const service = await startServer({ config, seedReal: false });
    try {
      expect((await probeService(config.port)).kind).toBe('agentic-os');
      const status = await new Promise<number | undefined>((resolve, reject) => {
        http.get(service.url + '/api/health', { headers: { Host: 'hostile.example' }, agent: false }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
      });
      expect(status).toBe(403);
      await expect(startServer({ config: { ...config, port: await freePort() }, seedReal: false })).rejects.toThrow(/owns|own/);
    } finally { await Promise.all([service.stop(), service.stop()]); }
    expect(await probeService(config.port)).toEqual({ kind: 'free' });
    const second = await startServer({ config, seedReal: false });
    await second.stop();
  });

  it.runIf(process.platform === 'win32')('ends a real inert discovery job before retiring the service broker', async () => {
    const { config } = testConfig(); config.port = await freePort();
    let reader!: JsonRpcProcess;
    const service = await startServer({ config, seedReal: false, contextFactory: (cfg, options) => {
      const ctx = createContext(cfg, options);
      // Only a test Node child, with its own finite fallback lifetime. It never reads stdin or opens an account.
      reader = new JsonRpcProcess({ path: process.execPath, needsShell: false }, cfg.dataDir,
        ['-e', 'setTimeout(() => process.exit(65), 20000)'], undefined, undefined, undefined,
        { jobs: runtimeJobs, runtime: 'codex', discoveryOnly: true });
      return ctx;
    } });
    try {
      await reader.own();
      expect(reader.tree()?.job).toBe('attached');
      expect(reader.currentIdentity()?.pid).toBeGreaterThan(0);
      await service.stop();
      await reader.exited;
      expect(reader.confirmedJobEnd()).toBe(true);
      expect(reader.cleanupCause()).toBe('forced');
      expect(await probeService(config.port)).toEqual({ kind: 'free' });
    } finally {
      // A failed stop must keep the broker and lock available until this disposable child is gone.
      await reader.exited;
      await service.stop();
    }
  }, 40_000);

  it('does not initialize workspace data when the port belongs to another listener', async () => {
    const { config } = testConfig();
    const listener = http.createServer((_req, res) => res.end('a different service'));
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    config.port = (listener.address() as AddressInfo).port;
    try {
      await expect(startServer({ config, seedReal: false })).rejects.toThrow(/occupied/);
      expect(fs.existsSync(path.join(config.dataDir, 'workspace.json'))).toBe(false);
    } finally { await new Promise<void>((resolve) => listener.close(() => resolve())); }
  });

  it('holds a canonical data lock across alias spellings and releases it exactly on request', async () => {
    const root = tmpDir();
    const release = await lockDataFolder(root);
    try { await expect(lockDataFolder(path.join(root, '.'))).rejects.toThrow(); }
    finally { await release(); }
    const again = await lockDataFolder(root);
    await again();
  });

  it('stops only an injected owned helper and refuses later spawns without affecting an independent scope', async () => {
    const a = new ProcessScope();
    const b = new ProcessScope();
    const bin = { path: process.execPath, needsShell: false };
    const child = new EventEmitter(), end = vi.fn(() => { child.emit('close', 0); });
    a.track(child as ChildProcess, end);
    const independent = b.run(() => runCli(bin, ['-e', 'console.log("independent")']));
    await a.stop();
    expect(end).toHaveBeenCalledTimes(1);
    expect((await independent).stdout.trim()).toBe('independent');
    await expect(a.run(() => runCli(bin, ['-e', 'process.exit(0)']))).rejects.toThrow(/shutting down/);
    await b.stop();
  });

  it('keeps the proxy open and interrupts when quit races a delayed turn/start acknowledgement', async () => {
    const root = tmpDir();
    const sessions = path.join(root, 'sessions');
    fs.mkdirSync(sessions);
    vi.stubEnv('AGENTIC_OS_CODEX_SESSIONS', sessions);
    const marker = path.join(root, 'starting');
    const fake = FAKE_DAEMON.replace("reply(m.id, { turn: { id: turnId, status: 'inProgress' } });", `fs.writeFileSync(${JSON.stringify(marker)}, 'started'); setTimeout(() => reply(m.id, { turn: { id: turnId, status: 'inProgress' } }), 400);`).replace("note('turn/started', { threadId: t.id, turn: { id: turnId } });", "setTimeout(() => note('turn/started', { threadId: t.id, turn: { id: turnId } }), 400);");
    const bin = resolveBinary(fakeShim(path.join(root, 'bin'), 'codex', `${fake}\nfakeDaemon();`))!;
    const runner = new TurnRunner({ resolve: () => bin, dataDir: root, codexDaemon: true });
    const scope = new ProcessScope();
    try {
      const turn = scope.run(() => runner.start({ provider: 'codex', kind: 'new', cwd: root, message: 'SLOW', permission: 'read-only' }));
      await waitFor(() => fs.existsSync(marker) || undefined);
      scope.seal();
      await runner.shutdown();
      await scope.stop();
      expect(turn.state).toBe('stopped');
      const logs = fs.readdirSync(path.join(sessions, '2026/10/02')).map((name) => fs.readFileSync(path.join(sessions, '2026/10/02', name), 'utf8')).join('');
      expect(logs).toContain('interrupted');
    } finally { await runner.shutdown(); await scope.stop(); vi.unstubAllEnvs(); }
  });
});
