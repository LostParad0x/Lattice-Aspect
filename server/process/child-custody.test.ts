import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createContext } from '../app.js';
import { loadConfig } from '../config.js';
import { ConnectionsRegistry } from '../connections/registry.js';
import { SkillsService } from '../connections/skills.js';
import { defaultTerminate, LaunchProfiles } from '../local/profiles.js';
import { attachChildProcessCustody } from './child-custody.js';
import type { BrokerEndJobResult, BrokerJobSnapshot, ProcessHost, VerifiedProcessIdentity } from './contract.js';

const tempDirs: string[] = [];
const spawnedChildren: ChildProcess[] = [];
const spawnedPids: number[] = [];

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

async function waitForPidGone(pid: number, ms = 4_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!pidIsAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !pidIsAlive(pid);
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen({ host: '127.0.0.1', port: 0 }, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function createStandInProcessHost(opts: { readonly ready: boolean }) {
  const ownCalls: Array<{ key: string; pid: number; executablePath: string }> = [];
  const terminateTreeCalls: Array<{ key: string; adopt?: boolean }> = [];
  const terminateCalls: VerifiedProcessIdentity[] = [];
  const releaseCalls: string[] = [];
  const ownedPids = new Map<string, number>();

  const host: ProcessHost & {
    ownCommand: (
      key: string,
      pid: number,
      executablePath: string,
      activeProcessLimit?: number,
    ) => Promise<{ result: 'attached'; identity: VerifiedProcessIdentity }>;
  } = {
    health: () => ({ backend: 'rust-broker-5b', ready: opts.ready, serviceVerified: opts.ready }),
    async ownCommand(key: string, pid: number, executablePath: string) {
      ownCalls.push({ key, pid, executablePath });
      ownedPids.set(key, pid);
      return { result: 'attached', identity: { pid, createdAtNs: '123456789', executablePath } };
    },
    async spawn() {
      throw new Error('unused in child-custody test');
    },
    async inspect(target) {
      return { state: 'same', identity: target };
    },
    async terminate(target) {
      terminateCalls.push(target);
      try { process.kill(target.pid, 'SIGKILL'); } catch { /* already gone */ }
      return { state: 'gone', identity: target };
    },
    async terminateTree(key, options) {
      terminateTreeCalls.push({ key, adopt: options?.adopt });
      const pid = ownedPids.get(key);
      if (pid) {
        if (process.platform === 'win32') {
          try {
            execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5_000 });
          } catch { /* already gone */ }
        } else {
          try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
        }
      }
      return { result: 'ended', remaining: 0 };
    },
    async adoptMembers() {
      return { adopted: 0, missed: 0 };
    },
    async members() {
      return { present: false, members: [] };
    },
    async release(key) {
      releaseCalls.push(key);
      ownedPids.delete(key);
      return 'released';
    },
    async shutdown() {},
  };

  return { host, ownCalls, terminateTreeCalls, terminateCalls, releaseCalls };
}

afterEach(() => {
  while (spawnedChildren.length > 0) {
    const child = spawnedChildren.pop()!;
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }
  while (spawnedPids.length > 0) {
    const pid = spawnedPids.pop()!;
    if (pidIsAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('A8: ProcessHost kill routing for SkillsService.runGit and LaunchProfiles', () => {
  it('routes SkillsService git timeout termination through ProcessHost when ready and falls back cleanly when off or unavailable', async () => {
    const root = makeTempDir('lattice-a8-skills-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const registry = new ConnectionsRegistry(dataDir);
    const places = { claudeHome: path.join(root, 'claude'), codexHome: path.join(root, 'codex') };

    const activeBroker = createStandInProcessHost({ ready: true });
    const sockets = new Set<net.Socket>();
    const blackhole = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.setTimeout(3_000, () => socket.destroy());
      socket.once('close', () => sockets.delete(socket));
    });
    const drainSockets = () => {
      for (const s of sockets) s.destroy();
      sockets.clear();
    };
    const blackholePort = await new Promise<number>((resolve, reject) => {
      blackhole.once('error', reject);
      blackhole.listen({ host: '127.0.0.1', port: 0 }, () => {
        const addr = blackhole.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    try {
      // 1. Active ProcessHost: git timeout routes through ownCommand + terminateTree (no bare-PID fallback).
      const skillsBroker = new SkillsService({
        places,
        registry,
        dataDir,
        projects: () => [],
        gitProtocols: ['http'],
        gitTimeoutMs: 800,
        processHost: () => activeBroker.host,
      });
      await expect(
        skillsBroker.look({ git: { url: `http://127.0.0.1:${blackholePort}/hanging-skill.git` } }),
      ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
      drainSockets();
      expect(activeBroker.ownCalls.length).toBe(1);
      expect(activeBroker.ownCalls[0]!.key).toMatch(/^skills-git:/);
      expect(activeBroker.terminateTreeCalls.length).toBe(1);
      expect(activeBroker.terminateTreeCalls[0]!.key).toBe(activeBroker.ownCalls[0]!.key);

      // 2. ProcessHost unavailable (ready: false): falls back safely to legacy kill and still rejects cleanly.
      const unavailableBroker = createStandInProcessHost({ ready: false });
      const skillsUnavailable = new SkillsService({
        places,
        registry,
        dataDir,
        projects: () => [],
        gitProtocols: ['http'],
        gitTimeoutMs: 800,
        processHost: () => unavailableBroker.host,
      });
      await expect(
        skillsUnavailable.look({ git: { url: `http://127.0.0.1:${blackholePort}/hanging-skill-unavail.git` } }),
      ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
      drainSockets();
      expect(unavailableBroker.ownCalls.length).toBe(0);
      expect(unavailableBroker.terminateTreeCalls.length).toBe(0);

      // 3. ProcessHost off (undefined): falls back safely to legacy kill.
      const skillsOff = new SkillsService({
        places,
        registry,
        dataDir,
        projects: () => [],
        gitProtocols: ['http'],
        gitTimeoutMs: 800,
        processHost: () => undefined,
      });
      await expect(
        skillsOff.look({ git: { url: `http://127.0.0.1:${blackholePort}/hanging-skill-off.git` } }),
      ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
      drainSockets();
    } finally {
      drainSockets();
      blackhole.close();
    }
  }, 30_000);

  it('routes LaunchProfiles firm stop through ProcessHost when ready and falls back cleanly when off or unavailable', async () => {
    const root = makeTempDir('lattice-a8-profiles-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const fakeExe = path.join(root, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
    const fakeModel = path.join(root, 'demo.gguf');
    fs.writeFileSync(fakeExe, 'stub');
    fs.writeFileSync(fakeModel, 'stub');

    // Tiny real Node server script that answers GET /health (200) and ignores SIGTERM so firm kill is exercised.
    const serverScript = path.join(root, 'stub-llama.mjs');
    fs.writeFileSync(
      serverScript,
      [
        "import http from 'node:http';",
        "process.on('SIGTERM', () => {});",
        'const port = Number(process.argv[2]);',
        "const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: 'ok' })); });",
        "srv.listen(port, '127.0.0.1');",
      ].join('\n'),
      'utf8',
    );

    const runProfileStopScenario = async (getHost: () => ProcessHost | undefined) => {
      const port = await findFreePort();
      const profiles = new LaunchProfiles({
        dataDir: path.join(dataDir, `run-${port}`),
        pollMs: 50,
        graceMs: 120,
        propsMs: 200,
        processHost: getHost,
        spawn: (_cmd, _args, opts) => {
          const child = spawn(process.execPath, [serverScript, String(port)], { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
          spawnedChildren.push(child);
          return child;
        },
      });
      const created = await profiles.create({
        name: `Test Llama ${port}`,
        backend: 'llama-cpp',
        executable: fakeExe,
        model: fakeModel,
        port,
        contextTokens: 4096,
      });
      await profiles.start(created.profile.id);
      await profiles.settled(created.profile.id);
      const stopped = await profiles.stop(created.profile.id);
      expect(stopped.state).toBe('stopped');
    };

    // 1. Active ProcessHost: routes firm stop through ownCommand + terminateTree.
    const activeBroker = createStandInProcessHost({ ready: true });
    await runProfileStopScenario(() => activeBroker.host);
    expect(activeBroker.ownCalls.length).toBe(1);
    expect(activeBroker.ownCalls[0]!.key).toMatch(/^local-profile:/);
    expect(activeBroker.terminateTreeCalls.length).toBe(1);
    expect(activeBroker.terminateTreeCalls[0]!.key).toBe(activeBroker.ownCalls[0]!.key);

    // 2. ProcessHost unavailable (ready: false): falls back cleanly to defaultTerminate.
    const unavailableBroker = createStandInProcessHost({ ready: false });
    await runProfileStopScenario(() => unavailableBroker.host);
    expect(unavailableBroker.ownCalls.length).toBe(0);
    expect(unavailableBroker.terminateTreeCalls.length).toBe(0);

    // 3. ProcessHost off (undefined): falls back cleanly to defaultTerminate.
    await runProfileStopScenario(() => undefined);
  }, 30_000);

  it('wires nativeHosts.processHost into both ctx.skills and ctx.localProfiles in createContext', async () => {
    const dir = makeTempDir('lattice-a8-app-wire-');
    const cfg = loadConfig({ dataDir: dir, vaultPath: path.join(dir, 'missing-vault'), port: await findFreePort() });
    const ctx = createContext(cfg, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { processHost: true },
    });
    void ctx.rooms.stop();
    try {
      await ctx.nativeHosts!.start();
      expect(ctx.nativeHosts!.processHost).toBeDefined();
      const skillsOpts = (ctx.skills as unknown as { opts: { processHost?: () => ProcessHost | undefined } }).opts;
      expect(skillsOpts.processHost?.()).toBe(ctx.nativeHosts!.processHost);
      if (ctx.localProfiles) {
        const profOpts = (ctx.localProfiles as unknown as { opts: { processHost?: () => ProcessHost | undefined } }).opts;
        expect(profOpts.processHost?.()).toBe(ctx.nativeHosts!.processHost);
      }
    } finally {
      await ctx.nativeHosts!.stop();
    }
  }, 20_000);

  it('Part A: unattached ProcessHost falls back to legacy tree kill and ends BOTH root and descendant (never root-only host.terminate)', async () => {
    const root = makeTempDir('lattice-part-a-unattached-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const fakeExe = path.join(root, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
    const fakeModel = path.join(root, 'demo.gguf');
    fs.writeFileSync(fakeExe, 'stub');
    fs.writeFileSync(fakeModel, 'stub');
    const descendantPidFile = path.join(root, 'descendant.pid');

    // Stand-in server that spawns a real descendant process and writes its PID to disk.
    const serverScript = path.join(root, 'server-with-child.mjs');
    fs.writeFileSync(
      serverScript,
      [
        "import http from 'node:http';",
        "import fs from 'node:fs';",
        "import { spawn } from 'node:child_process';",
        "process.on('SIGTERM', () => {});",
        'const port = Number(process.argv[2]);',
        'const pidFile = process.argv[3];',
        "const grand = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 20000)'], { windowsHide: true, stdio: 'ignore' });",
        "fs.writeFileSync(pidFile, String(grand.pid), 'utf8');",
        "const srv = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: 'ok' })); });",
        "srv.listen(port, '127.0.0.1');",
        'setTimeout(() => process.exit(0), 20000);',
      ].join('\n'),
      'utf8',
    );

    // Ready ProcessHost whose ownCommand FAILS to attach (unattached job).
    const terminateCalls: VerifiedProcessIdentity[] = [];
    const terminateTreeCalls: string[] = [];
    const unattachedHost: ProcessHost & {
      ownCommand: () => Promise<{ result: 'failed'; code: number }>;
    } = {
      health: () => ({ backend: 'rust-broker-5b', ready: true, serviceVerified: true }),
      async ownCommand() {
        return { result: 'failed', code: 5 };
      },
      async spawn() { throw new Error('unused'); },
      async inspect(target) { return { state: 'same', identity: target }; },
      async terminate(target) {
        terminateCalls.push(target);
        // Root-only kill would leave descendant alive!
        try { process.kill(target.pid, 'SIGKILL'); } catch { /* ignore */ }
        return { state: 'gone', identity: target };
      },
      async terminateTree(key) {
        terminateTreeCalls.push(key);
        return { result: 'ended', remaining: 0 };
      },
      async adoptMembers() { return { adopted: 0, missed: 0 }; },
      async members(): Promise<BrokerJobSnapshot> { return { attached: false, members: [] }; },
      async release() { return 'released'; },
      async shutdown() {},
    };

    const port = await findFreePort();
    const profiles = new LaunchProfiles({
      dataDir,
      pollMs: 50,
      graceMs: 120,
      propsMs: 200,
      processHost: () => unattachedHost,
      spawn: (_cmd, _args, opts) => {
        const child = spawn(process.execPath, [serverScript, String(port), descendantPidFile], { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
        spawnedChildren.push(child);
        return child;
      },
    });

    const created = await profiles.create({
      name: 'Descendant Test Server',
      backend: 'llama-cpp',
      executable: fakeExe,
      model: fakeModel,
      port,
      contextTokens: 4096,
    });
    await profiles.start(created.profile.id);
    await profiles.settled(created.profile.id);
    const descendantPid = Number(fs.readFileSync(descendantPidFile, 'utf8').trim());
    expect(descendantPid).toBeGreaterThan(0);
    spawnedPids.push(descendantPid);
    expect(pidIsAlive(descendantPid)).toBe(true);

    const stopped = await profiles.stop(created.profile.id);
    expect(stopped.state).toBe('stopped');
    // Unattached ProcessHost must NEVER call root-only host.terminate() or terminateTree()!
    expect(terminateCalls).toEqual([]);
    expect(terminateTreeCalls).toEqual([]);
    // Legacy tree kill (taskkill /T /F) must have ended the descendant too!
    expect(await waitForPidGone(descendantPid, 4_000)).toBe(true);
  }, 30_000);

  it('Part A: confirmed job attach requires explicit remaining === 0 and reports unresolved stops (phase: failed, never Stopped.) when remaining > 0', async () => {
    const root = makeTempDir('lattice-part-a-remaining-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const fakeExe = path.join(root, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
    const fakeModel = path.join(root, 'demo.gguf');
    fs.writeFileSync(fakeExe, 'stub');
    fs.writeFileSync(fakeModel, 'stub');

    // Direct custody check: remaining undefined or > 0 must return false!
    const directChild = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 15000)'], { windowsHide: true, stdio: 'ignore' });
    spawnedChildren.push(directChild);
    const partialHost: ProcessHost & {
      ownCommand: (k: string, pid: number, exe: string) => Promise<{ result: 'attached'; identity: VerifiedProcessIdentity }>;
    } = {
      health: () => ({ backend: 'rust-broker-5b', ready: true, serviceVerified: true }),
      async ownCommand(_k, pid, exe) {
        return { result: 'attached', identity: { pid, createdAtNs: '999', executablePath: exe } };
      },
      async spawn() { throw new Error('unused'); },
      async inspect(t) { return { state: 'same', identity: t }; },
      async terminate(t) { return { state: 'gone', identity: t }; },
      async terminateTree(): Promise<BrokerEndJobResult> {
        return { result: 'ended' }; // missing explicit remaining === 0
      },
      async adoptMembers() { return { adopted: 0, missed: 0 }; },
      async members(): Promise<BrokerJobSnapshot> { return { attached: true, members: [] }; },
      async release() { return 'released'; },
      async shutdown() {},
    };
    const directCustody = attachChildProcessCustody({
      host: partialHost,
      key: 'test-explicit-zero',
      child: directChild,
      executablePath: process.execPath,
    })!;
    await directCustody.attached;
    expect(await directCustody.terminateViaHost({ adopt: true })).toBe(false);
    directChild.kill('SIGKILL');

    // LaunchProfiles: broker attached, kills root but reports remaining: 1 descendant still alive -> must report phase: 'failed' (never 'stopped'!).
    const serverScript = path.join(root, 'stub-rem.mjs');
    fs.writeFileSync(
      serverScript,
      [
        "import http from 'node:http';",
        "process.on('SIGTERM', () => {});",
        'const port = Number(process.argv[2]);',
        "const srv = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: 'ok' })); });",
        "srv.listen(port, '127.0.0.1');",
        'setTimeout(() => process.exit(0), 15000);',
      ].join('\n'),
      'utf8',
    );
    const remainingHost: ProcessHost & {
      ownCommand: (k: string, pid: number, exe: string) => Promise<{ result: 'attached'; identity: VerifiedProcessIdentity }>;
    } = {
      health: () => ({ backend: 'rust-broker-5b', ready: true, serviceVerified: true }),
      async ownCommand(_k, pid, exe) {
        return { result: 'attached', identity: { pid, createdAtNs: '111', executablePath: exe } };
      },
      async spawn() { throw new Error('unused'); },
      async inspect(t) { return { state: 'same', identity: t }; },
      async terminate(t) { return { state: 'gone', identity: t }; },
      async terminateTree(): Promise<BrokerEndJobResult> {
        return { result: 'remaining', remaining: 1 };
      },
      async adoptMembers() { return { adopted: 0, missed: 0 }; },
      async members(): Promise<BrokerJobSnapshot> {
        return {
          attached: true,
          members: [{ pid: 999999, createdAtNs: '111', role: 'other', state: 'running' }],
        };
      },
      async release() { return 'released'; },
      async shutdown() {},
    };

    const port = await findFreePort();
    const profiles = new LaunchProfiles({
      dataDir,
      pollMs: 50,
      graceMs: 120,
      propsMs: 200,
      processHost: () => remainingHost,
      spawn: (_cmd, _args, opts) => {
        const child = spawn(process.execPath, [serverScript, String(port)], { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
        spawnedChildren.push(child);
        return child;
      },
    });
    const created = await profiles.create({
      name: 'Remaining Descendant Server',
      backend: 'llama-cpp',
      executable: fakeExe,
      model: fakeModel,
      port,
      contextTokens: 4096,
    });
    await profiles.start(created.profile.id);
    await profiles.settled(created.profile.id);

    const stopView = await profiles.stop(created.profile.id);
    expect(stopView.state).toBe('failed');
    expect(stopView.detail).toMatch(/descendant|unresolved/i);
    expect(stopView.detail).not.toBe('Stopped.');
    // Ensure defaultTerminate is still exported and callable
    expect(typeof defaultTerminate).toBe('function');
  }, 30_000);

  it('Part A: SkillsService.runGit rejects with explicit unresolved-stop message when attached ProcessHost reports remaining > 0', async () => {
    const root = makeTempDir('lattice-part-a-skills-rem-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const registry = new ConnectionsRegistry(dataDir);
    const places = { claudeHome: path.join(root, 'claude'), codexHome: path.join(root, 'codex') };

    const hangingScript = path.join(root, 'fake-git.mjs');
    fs.writeFileSync(hangingScript, 'setTimeout(() => process.exit(0), 15000);\n', 'utf8');
    // Wrap node in a small .cmd? No, spawn process.execPath directly as gitBinary? SkillsService passes git args to gitBinary.
    // Instead use a blackhole HTTP server with real git and a broker that kills root via taskkill /PID <pid> /F (without /T) OR reports remaining: 1.
    const sockets = new Set<net.Socket>();
    const blackhole = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.setTimeout(3_000, () => socket.destroy());
      socket.once('close', () => sockets.delete(socket));
    });
    const blackholePort = await new Promise<number>((resolve, reject) => {
      blackhole.once('error', reject);
      blackhole.listen({ host: '127.0.0.1', port: 0 }, () => {
        const addr = blackhole.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    const ownedPids = new Map<string, number>();
    const remainingBroker: ProcessHost & {
      ownCommand: (k: string, pid: number, exe: string) => Promise<{ result: 'attached'; identity: VerifiedProcessIdentity }>;
    } = {
      health: () => ({ backend: 'rust-broker-5b', ready: true, serviceVerified: true }),
      async ownCommand(k, pid, exe) {
        ownedPids.set(k, pid);
        return { result: 'attached', identity: { pid, createdAtNs: '222', executablePath: exe } };
      },
      async spawn() { throw new Error('unused'); },
      async inspect(t) { return { state: 'same', identity: t }; },
      async terminate(t) { return { state: 'gone', identity: t }; },
      async terminateTree(k): Promise<BrokerEndJobResult> {
        const pid = ownedPids.get(k);
        if (pid && process.platform === 'win32') {
          try {
            execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5_000 });
          } catch { /* ignore */ }
        }
        return { result: 'remaining', remaining: 1 };
      },
      async adoptMembers() { return { adopted: 0, missed: 0 }; },
      async members(): Promise<BrokerJobSnapshot> { return { attached: true, members: [] }; },
      async release() { return 'released'; },
      async shutdown() {},
    };

    try {
      const skills = new SkillsService({
        places,
        registry,
        dataDir,
        projects: () => [],
        gitProtocols: ['http'],
        gitTimeoutMs: 700,
        processHost: () => remainingBroker,
      });
      await expect(
        skills.look({ git: { url: `http://127.0.0.1:${blackholePort}/hanging.git` } }),
      ).rejects.toMatchObject({
        code: 'UNAVAILABLE',
        message: expect.stringMatching(/descendant|remaining|could not be confirmed/i),
      });
    } finally {
      for (const s of sockets) s.destroy();
      blackhole.close();
    }
  }, 30_000);
});
