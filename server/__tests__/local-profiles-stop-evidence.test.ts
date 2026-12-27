import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LaunchProfiles } from '../local/profiles.js';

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

function writeServerWithGrandchildScript(root: string): string {
  const script = path.join(root, 'server-with-grandchild.mjs');
  fs.writeFileSync(
    script,
    [
      "import http from 'node:http';",
      "import fs from 'node:fs';",
      "import { spawn } from 'node:child_process';",
      "process.on('SIGTERM', () => {});",
      'const port = Number(process.argv[2]);',
      'const pidFile = process.argv[3];',
      "const grand = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 25000)'], { windowsHide: true, detached: true, stdio: 'ignore' });",
      'grand.unref();',
      "fs.writeFileSync(pidFile, String(grand.pid), 'utf8');",
      "const srv = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: 'ok' })); });",
      "srv.listen(port, '127.0.0.1');",
      'setTimeout(() => process.exit(0), 25000);',
    ].join('\n'),
    'utf8',
  );
  return script;
}

function makeFakeModelAndExe(root: string) {
  const fakeExe = path.join(root, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
  const fakeModel = path.join(root, 'demo.gguf');
  fs.writeFileSync(fakeExe, 'stub');
  fs.writeFileSync(fakeModel, 'stub');
  return { fakeExe, fakeModel };
}

afterEach(() => {
  while (spawnedChildren.length > 0) {
    const c = spawnedChildren.pop()!;
    if (c.exitCode === null && c.signalCode === null) {
      try { c.kill('SIGKILL'); } catch { /* already gone */ }
    }
  }
  while (spawnedPids.length > 0) {
    const pid = spawnedPids.pop()!;
    if (pidIsAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('Part A Follow-up B — Local model server Stop evidence (J10-22)', () => {
  it('(1) reports stopped when root + descendant actually ended even if taskkill exits non-zero (128 race)', async () => {
    const root = makeTempDir('lattice-stop-ev-128-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const { fakeExe, fakeModel } = makeFakeModelAndExe(root);
    const script = writeServerWithGrandchildScript(root);
    const descendantPidFile = path.join(root, 'grand.pid');
    const port = await findFreePort();

    let descendantPid = 0;
    const profiles = new LaunchProfiles({
      dataDir,
      pollMs: 50,
      graceMs: 120,
      propsMs: 200,
      verifyDescendantsMs: 800,
      spawn: (_cmd, _args, opts) => {
        const child = spawn(process.execPath, [script, String(port), descendantPidFile], { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
        spawnedChildren.push(child);
        return child;
      },
      // Simulate taskkill /F /T returning exit code 128 (false) AFTER root & descendant actually ended.
      terminate: async (child, firm) => {
        if (!firm) return false;
        if (descendantPid > 0) {
          try { process.kill(descendantPid, 'SIGKILL'); } catch { /* gone */ }
        }
        try { child.kill('SIGKILL'); } catch { /* gone */ }
        await new Promise((r) => setTimeout(r, 100));
        return false; // taskkill exit 128 race!
      },
    });

    const created = await profiles.create({
      name: 'Stop Evidence 128 Race',
      backend: 'llama-cpp',
      executable: fakeExe,
      model: fakeModel,
      port,
      contextTokens: 4096,
    });
    await profiles.start(created.profile.id);
    await profiles.settled(created.profile.id);
    descendantPid = Number(fs.readFileSync(descendantPidFile, 'utf8').trim());
    expect(descendantPid).toBeGreaterThan(0);
    spawnedPids.push(descendantPid);
    expect(pidIsAlive(descendantPid)).toBe(true);

    const stopped = await profiles.stop(created.profile.id);
    expect(stopped.state).toBe('stopped');
    expect(stopped.detail).toBe('Stopped.');
    expect(await waitForPidGone(descendantPid, 3_000)).toBe(true);
  }, 30_000);

  it('(2) reports failed (unresolved) — never stopped or flickering to stopped — when taskkill exits 0 while a verified descendant stays alive', async () => {
    const root = makeTempDir('lattice-stop-ev-surviving-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const { fakeExe, fakeModel } = makeFakeModelAndExe(root);
    const script = writeServerWithGrandchildScript(root);
    const descendantPidFile = path.join(root, 'grand.pid');
    const port = await findFreePort();

    let sawStoppedDuringEnd = false;
    let profileId = '';
    const profiles = new LaunchProfiles({
      dataDir,
      pollMs: 50,
      graceMs: 120,
      propsMs: 200,
      verifyDescendantsMs: 800,
      spawn: (_cmd, _args, opts) => {
        const child = spawn(process.execPath, [script, String(port), descendantPidFile], { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
        spawnedChildren.push(child);
        return child;
      },
      // Simulate taskkill exiting 0 (true) after killing ONLY the root, leaving the real grandchild alive!
      terminate: async (child, firm) => {
        if (!firm) return false;
        try { child.kill('SIGKILL'); } catch { /* gone */ }
        // Wait for child 'exit' event to fire and verify phase did NOT flicker to 'stopped' mid-end(run)!
        await new Promise((r) => setTimeout(r, 150));
        if (profileId && profiles.get(profileId).state === 'stopped') {
          sawStoppedDuringEnd = true;
        }
        return true; // taskkill claims exit 0 despite surviving descendant!
      },
    });

    const created = await profiles.create({
      name: 'Stop Evidence Surviving Descendant',
      backend: 'llama-cpp',
      executable: fakeExe,
      model: fakeModel,
      port,
      contextTokens: 4096,
    });
    profileId = created.profile.id;
    await profiles.start(profileId);
    await profiles.settled(profileId);
    const descendantPid = Number(fs.readFileSync(descendantPidFile, 'utf8').trim());
    expect(descendantPid).toBeGreaterThan(0);
    spawnedPids.push(descendantPid);
    expect(pidIsAlive(descendantPid)).toBe(true);

    const stopView = await profiles.stop(profileId);
    expect(sawStoppedDuringEnd).toBe(false);
    expect(stopView.state).toBe('failed');
    expect(stopView.detail).toMatch(/descendant|unresolved/i);
    expect(stopView.detail).not.toBe('Stopped.');
    // Confirm the descendant actually stayed alive during the check, then clean it up in afterEach.
    expect(pidIsAlive(descendantPid)).toBe(true);
  }, 30_000);

  it('(3) real child + grandchild terminated cleanly via defaultTerminate reports stopped with zero orphans', async () => {
    const root = makeTempDir('lattice-stop-ev-clean-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const { fakeExe, fakeModel } = makeFakeModelAndExe(root);
    const script = writeServerWithGrandchildScript(root);
    const descendantPidFile = path.join(root, 'grand.pid');
    const port = await findFreePort();

    const profiles = new LaunchProfiles({
      dataDir,
      pollMs: 50,
      graceMs: 120,
      propsMs: 200,
      verifyDescendantsMs: 800,
      spawn: (_cmd, _args, opts) => {
        const child = spawn(process.execPath, [script, String(port), descendantPidFile], { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
        spawnedChildren.push(child);
        return child;
      },
    });

    const created = await profiles.create({
      name: 'Stop Evidence Clean Tree',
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
    expect(stopped.detail).toBe('Stopped.');
    expect(await waitForPidGone(descendantPid, 3_000)).toBe(true);
  }, 30_000);
});
