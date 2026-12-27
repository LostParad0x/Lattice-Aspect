import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import type * as childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { IPty } from 'node-pty';
import { RuntimeJobs } from '../agents/managed/runtime-job.js';
import { StartedChild } from '../agents/managed/runtime-starter.js';
import { ownedProcess } from '../agents/managed/owned-process.js';
import { TERMINAL_LIMITS, TerminalManager, type TerminalJobs, type TerminalServerMessage } from '../terminal/manager.js';
import { call, testApp, tmpDir, waitFor } from './helpers.js';
import { StandIns } from './stand-in-ends.js';

/**
 * Herdr H5 (2026-11-07): a job per Terminal-panel session. Stand-ins only: Windows PowerShell as the stand-in shell, a
 * fresh broker instance (never the service's), and Node children that end themselves. Process caps: at most two shells,
 * one broker and four stand-in processes at once; every stand-in ends itself within 60 s, and afterAll ends what a
 * failed test left, by the PID this file started. Nothing here touches the owner’s app or a real agent.
 */
const execFileCalls = vi.hoisted(() => [] as string[]);
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof childProcess>();
  // every execFile in the terminal path is recorded (the tree end by PID would be one): the job path must use none
  const execFile = ((file: string, ...rest: unknown[]) => { execFileCalls.push(String(file)); return (real.execFile as (...a: unknown[]) => unknown)(file, ...rest); }) as unknown as typeof real.execFile;
  return { ...real, execFile };
});

const windows = process.platform === 'win32';
// the broker compares the image Windows reports: the real file behind a linked node.exe (nvm)
const node = windows ? fs.realpathSync.native(process.execPath) : process.execPath;
// what a failed test left is ended at the end by its exact identity, never by a number that may be another process's by
// then (stand-in-ends.ts; open fault 2, 2026-11-23)
const started = new StandIns();
const children: ChildProcess[] = [];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };
const gone = async (pid: number, ms = 10_000) => { const t0 = Date.now(); while (alive(pid) && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 100)); return !alive(pid); };
/** A Node stand-in this test started directly (ended by its handle at the end); it ends itself after 60 s. */
const standIn = () => { const c = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore', windowsHide: true }); children.push(c); return c; };
/** The console hosts (ConPTY) this test process holds. */
function consoleHosts(): number[] {
  const r = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${process.pid}' | Where-Object { $_.Name -match '^(conhost|OpenConsole)\\.exe$' } | ForEach-Object { $_.ProcessId }`], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  return (r.stdout ?? '').split(/\r?\n/).map((s) => Number(s.trim())).filter((n) => n > 0);
}

afterAll(async () => {
  for (const c of children) if (c.exitCode === null) c.kill();
  await started.endAll();
}, 60_000);

describe.runIf(windows)('the broker\'s terminal path (kill-on-close, release)', () => {
  // docs/DECISIONS.md, "Kill-on-close, for terminals only. Runtime jobs deliberately have none": since the spawn package
  // (2026-11-13) Claude, Codex, agy and Grok are created by the broker in its jobs (runtime-starter.ts), so the runtime here
  // is started that way, with a child of its own born in its job, beside one Node spawned and the broker attached (Hermes,
  // Cursor, and every runtime with the starter off)
  it('a terminal job ends its member when the broker\'s handle closes; a runtime job still does not (H1 unchanged), for a runtime the broker started and what it started, and for one Node spawned', async () => {
    const jobs = new RuntimeJobs();
    try {
      const term = standIn(), spawned = standIn();
      expect(await jobs.ownTerminal(`terminal:${randomUUID()}`, term.pid!, node)).toBeDefined();
      expect(await jobs.own(randomUUID(), spawned.pid!, node)).toBeDefined();
      const eager = path.join(tmpDir('terminal-job-'), 'eager.cjs');
      fs.writeFileSync(eager, "const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore'});c.unref();process.stdout.write(c.pid+'\\n');process.stdin.resume();setTimeout(()=>process.exit(9),60000).unref();");
      const key = randomUUID();
      const runtime = new StartedChild(node, [eager], { cwd: path.dirname(eager) }, { key, executable: node }, jobs);
      let out = ''; runtime.stdout.on('data', (d: Buffer) => { out += String(d); }); runtime.stderr.resume();
      const owned = ownedProcess(runtime as never, 6000, undefined, { jobs, key, executable: node });
      await owned.own();
      expect(owned.tree()?.job).toBe('attached');
      await waitFor(() => out.includes('\n') || undefined, 15_000);
      const grandchild = Number(out.trim());
      started.push(runtime.pid!, grandchild);
      expect((await jobs.members(key)).members.map((m) => m.pid)).toEqual(expect.arrayContaining([runtime.pid, grandchild]));
      jobs.stop();
      expect(await gone(term.pid!, 15_000)).toBe(true);
      await new Promise((r) => setTimeout(r, 1000));
      expect(alive(spawned.pid!)).toBe(true);
      expect(alive(runtime.pid!)).toBe(true);
      expect(alive(grandchild)).toBe(true);
    } finally { jobs.stop(); }
  }, 60_000);

  it('release lets a terminal job go without ending what is in it', async () => {
    const jobs = new RuntimeJobs();
    try {
      const term = standIn(), key = `terminal:${randomUUID()}`;
      expect(await jobs.ownTerminal(key, term.pid!, node)).toBeDefined();
      expect(await jobs.release(key)).toBe('released');
      expect(await jobs.endJob(key)).toEqual({ result: 'detached' });
      jobs.stop();
      await new Promise((r) => setTimeout(r, 1500));
      expect(alive(term.pid!)).toBe(true);
    } finally { jobs.stop(); }
  }, 60_000);
});

describe.runIf(windows)('Terminal panel sessions in a job', () => {
  const broker = new RuntimeJobs();
  const calls: string[] = [];
  const owned: Array<Promise<unknown>> = [];
  const jobs: TerminalJobs = {
    ownTerminal: (key, pid, exe, owner) => { calls.push(`own:${key}`); const p = broker.ownTerminal(key, pid, exe, owner); owned.push(p); return p; },
    endJob: async (key) => { const r = await broker.endJob(key); calls.push(`end-job:${key}:${r.result}`); return r; },
    detach: (key) => { calls.push(`detach:${key}`); broker.detach(key); },
    release: async (key) => { const r = await broker.release(key); calls.push(`release:${key}:${r}`); return r; },
  };
  let t: ReturnType<typeof testApp>, rootId: string, dir: string, spawner: string, m: TerminalManager;
  beforeAll(async () => {
    t = testApp();
    dir = tmpDir('aos-termjob-');
    rootId = `project:${(await call(t.app, 'POST', '/api/projects', { name: 'TermJob', kind: 'code', rootPath: dir })).json.id}`;
    // started by the shell: a detached grandchild with no console that ends itself after 60 s, then the starter exits, so
    // neither a walk from the shell by parent PID nor closing the console reaches the grandchild; only its job does
    spawner = path.join(dir, 'spawn-orphan.cjs');
    fs.writeFileSync(spawner, "const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{detached:true,stdio:'ignore'});c.unref();require('fs').writeFileSync(process.argv[2],String(c.pid));\n");
    expect(await broker.warm()).toBe(true);
    m = new TerminalManager({ dataDir: t.config.dataDir, files: t.ctx.files, jobs });
  }, 60_000);
  afterAll(async () => { await m?.stop(); broker.stop(); }, 30_000);

  /** One session whose shell has started an orphaned grandchild; returns the session and the grandchild's PID. */
  async function sessionWithOrphan(name: string) {
    const rec = await m.create({ root: rootId, path: '', cols: 100, rows: 30 });
    const seen: TerminalServerMessage[] = [];
    m.attach(rec.id, { id: `v-${name}`, send: (msg) => seen.push(msg) });
    // the job is attached before the shell is asked for anything (in the service the broker is warm from boot)
    expect(await owned[owned.length - 1]).toMatchObject({ pid: rec.pid });
    const pidFile = path.join(dir, `${name}.pid`);
    m.input(rec.id, `v-${name}`, `& '${process.execPath}' '${spawner}' '${pidFile}'\r`);
    const orphan = Number(await waitFor(() => (fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim()) || undefined, 30_000));
    started.push(orphan);
    expect(alive(orphan)).toBe(true);
    return { rec, seen, orphan };
  }

  it('End session ends the shell and its orphaned grandchild by job, with no taskkill', async () => {
    const hosts = consoleHosts().length;
    const { rec, seen, orphan } = await sessionWithOrphan('end');
    execFileCalls.length = 0;
    m.end(rec.id);
    await waitFor(() => seen.find((x) => x.t === 'exit'), 15_000);
    expect(m.get(rec.id)).toMatchObject({ live: false, endedReason: 'ended' });
    expect(await gone(rec.pid!)).toBe(true);
    expect(await gone(orphan)).toBe(true);
    expect(calls).toContain(`end-job:terminal:${rec.id}:ended`);
    await waitFor(() => calls.includes(`detach:terminal:${rec.id}`) || undefined, 5000);
    expect(execFileCalls.filter((f) => /taskkill/i.test(f))).toEqual([]);
    // the console was released with the shell
    await waitFor(() => consoleHosts().length <= hosts || undefined, 15_000);
  }, 90_000);

  it('a shell that exits by itself releases its console and its job; what it started keeps running, as before jobs', async () => {
    const hosts = consoleHosts().length;
    const { rec, seen, orphan } = await sessionWithOrphan('self');
    m.input(rec.id, 'v-self', 'exit 3\r');
    await waitFor(() => seen.find((x) => x.t === 'exit'), 20_000);
    expect(m.get(rec.id)).toMatchObject({ live: false, endedReason: 'exited', exitCode: 3 });
    await waitFor(() => calls.includes(`release:terminal:${rec.id}:released`) || undefined, 10_000);
    expect(calls.filter((c) => c.startsWith('end-job:') && c.includes(rec.id))).toEqual([]);
    await waitFor(() => consoleHosts().length <= hosts || undefined, 15_000);
    expect(alive(orphan)).toBe(true);
    process.kill(orphan);
    expect(await gone(orphan)).toBe(true);
  }, 90_000);

  it('Quit ends every session the service started, each by its job, and nothing else', async () => {
    const other = standIn();
    const a = await sessionWithOrphan('quit-a');
    const b = await sessionWithOrphan('quit-b');
    execFileCalls.length = 0;
    await m.stop();
    for (const s of [a, b]) {
      expect(m.get(s.rec.id)).toMatchObject({ live: false, endedReason: 'service-stopped' });
      expect(calls).toContain(`end-job:terminal:${s.rec.id}:ended`);
      expect(await gone(s.rec.pid!)).toBe(true);
      expect(await gone(s.orphan)).toBe(true);
    }
    expect(execFileCalls.filter((f) => /taskkill/i.test(f))).toEqual([]);
    expect(alive(other.pid!)).toBe(true);
    other.kill();
  }, 120_000);
});

describe.runIf(windows)('a session without a job', () => {
  // Open fault 2 (2026-11-23): node-pty 1.1.0's kill() ends the console's processes by their numbers through a helper, and
  // when the helper fails because the shell has gone it ends the shell's number five seconds later (measured 4.9 s after the
  // shell's exit), whatever process holds it then. End session now closes the console directly (closeConsole). Every
  // process.kill is recorded here and only the alive check (signal 0) is passed on, so even the old code ends nothing.
  it('End session closes the console directly: the shell and a program it runs end, and no process is ended by its number, not even five seconds later', async () => {
    const t = testApp();
    const dir = tmpDir('aos-termnojob-');
    const rootId = `project:${(await call(t.app, 'POST', '/api/projects', { name: 'NoJob', kind: 'code', rootPath: dir })).json.id}`;
    const m = new TerminalManager({ dataDir: t.config.dataDir, files: t.ctx.files, jobs: null });
    const real = process.kill.bind(process), byNumber: Array<{ pid: number; signal: unknown }> = [];
    const spy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => { if (signal === 0) return real(pid, 0); byNumber.push({ pid, signal }); return true; }) as typeof process.kill);
    try {
      const rec = await m.create({ root: rootId, path: '' });
      const seen: TerminalServerMessage[] = [];
      m.attach(rec.id, { id: 'v', send: (msg) => seen.push(msg) });
      // a program the shell runs in the foreground, attached to its console (it ends itself after 60 s)
      const pidFile = path.join(dir, 'foreground.pid');
      m.input(rec.id, 'v', `& '${process.execPath}' -e "require('fs').writeFileSync('${pidFile.replace(/\\/g, '/')}', String(process.pid)); setTimeout(()=>{},60000)"\r`);
      const foreground = Number(await waitFor(() => (fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim()) || undefined, 30_000));
      started.push(foreground);
      execFileCalls.length = 0;
      m.end(rec.id);
      await waitFor(() => seen.find((x) => x.t === 'exit'), 15_000);
      expect(m.get(rec.id)).toMatchObject({ live: false, endedReason: 'ended' });
      expect(await gone(rec.pid!)).toBe(true);
      expect(await gone(foreground)).toBe(true);
      // past node-pty's own five seconds: nothing was ended by a number
      await new Promise((r) => setTimeout(r, 6000));
      expect(byNumber).toEqual([]);
      expect(execFileCalls).toEqual([]);
    } finally { spy.mockRestore(); await m.stop(); }
  }, 90_000);
});

describe('End session without a job, on a stand-in pty', () => {
  /** A stand-in pty with node-pty 1.1.0's ConPTY agent shape (or without it), recording what is called on it. */
  function shapedPty(shaped: boolean) {
    const calls: string[] = [];
    let onExit: (e: { exitCode: number }) => void = () => undefined;
    const agent = { _useConpty: true, _pty: 7, _useConptyDll: false, _inSocket: { destroy: () => calls.push('input closed') }, _ptyNative: { kill: (id: number, dll: boolean) => { calls.push(`console closed ${id} ${dll}`); setTimeout(() => onExit({ exitCode: 1 }), 5); } }, _conoutSocketWorker: { dispose: () => calls.push('output worker disposed') } };
    const p = { pid: 999_998, ...(shaped ? { _agent: agent } : {}), onData: () => ({ dispose() {} }), onExit: (cb: (e: { exitCode: number }) => void) => { onExit = cb; return { dispose() {} }; }, write() {}, resize() {}, kill() { calls.push('pty.kill'); } } as unknown as IPty;
    return { calls, mod: { spawn: () => p } as unknown as ConstructorParameters<typeof TerminalManager>[0]['ptyModule'] };
  }
  async function endOne(shaped: boolean) {
    const t = testApp(), dir = tmpDir('aos-termshape-');
    const rootId = `project:${(await call(t.app, 'POST', '/api/projects', { name: 'Shape', kind: 'code', rootPath: dir })).json.id}`;
    const { calls, mod } = shapedPty(shaped);
    const m = new TerminalManager({ dataDir: t.config.dataDir, files: t.ctx.files, jobs: null, ptyModule: mod });
    if (!(await m.availability()).ok) return undefined; // no PowerShell to name as the shell
    const rec = await m.create({ root: rootId, path: '' });
    m.end(rec.id);
    await new Promise((r) => setTimeout(r, 1800));
    return calls;
  }
  it('closes the console through node-pty\'s agent (input, console, output worker) and never calls its kill()', async () => {
    const calls = await endOne(true);
    if (!calls) return;
    expect(calls).toEqual(['input closed', 'console closed 7 false', 'output worker disposed']);
  });
  it('a pty without that shape is not ended at all: an end by number is never the fallback', async () => {
    const calls = await endOne(false);
    if (!calls) return;
    expect(calls).toEqual([]);
  });
});

describe('one call into the terminal backend at a time (node-pty 1.1.0\'s native list, upstream issue 921)', () => {
  // The lost test worker (2026-11-24): node-pty 1.1.0 keeps every console in one process-wide list that each shell's exit
  // thread changes when its shell ends, and that spawn, resize and closing a console read or change from the main thread,
  // with no lock; two shells ending at once, or a call while an exit thread takes its console off the list, can end the
  // process with an access violation. Quit ended every session at once. Stand-ins only (no process): each stand-in shell's
  // exit thread is modelled as a window between its end and the native exit report (_$onProcessExit, which node-pty calls
  // only after the console is off the list), and every backend call made while any shell is in that window is recorded.
  const WINDOW_MS = 60;
  function nativeList() {
    let inWindow = 0, maxInWindow = 0, nextPid = 990_000;
    const during: string[] = [], ended: string[] = [];
    const ptys = new Map<number, { die(): void }>();
    const call = (what: string) => { if (inWindow > 0) during.push(what); };
    const mod = {
      spawn: () => {
        call('spawn');
        const pid = nextPid++;
        let onExit: (e: { exitCode: number }) => void = () => undefined, dead = false;
        const agent = { _useConpty: true, _pty: pid, _useConptyDll: false, _exitCode: undefined as number | undefined, _inSocket: { destroy() {} }, _conoutSocketWorker: { dispose() {} }, _ptyNative: { kill: () => { call('kill'); die(); } }, _$onProcessExit(code: number) { this._exitCode = code; } };
        // node-pty's exit thread: the console leaves the native list (the window), then the exit is reported on the main
        // thread by looking up the agent's _$onProcessExit; its exit event follows later (node-pty flushes output first)
        const die = () => {
          if (dead) return; dead = true; ended.push(String(pid));
          inWindow++; maxInWindow = Math.max(maxInWindow, inWindow);
          setTimeout(() => { inWindow--; agent._$onProcessExit(1); setTimeout(() => onExit({ exitCode: 1 }), 20); }, WINDOW_MS);
        };
        ptys.set(pid, { die });
        return { pid, _agent: agent, onData: () => ({ dispose() {} }), onExit: (cb: (e: { exitCode: number }) => void) => { onExit = cb; return { dispose() {} }; }, write() {}, resize: () => call('resize'), kill() { call('pty.kill'); } } as unknown as IPty;
      },
    };
    const keys = new Map<string, number>();
    const jobs: TerminalJobs = {
      ownTerminal: async (key, pid) => { keys.set(key, pid); return { pid, createdAt: '1', executable: 'pwsh.exe' }; },
      endJob: async (key) => { await new Promise((r) => setTimeout(r, 2)); ptys.get(keys.get(key)!)?.die(); return { result: 'ended' }; },
      detach: () => undefined,
      release: async () => 'released',
    };
    return { mod: mod as unknown as ConstructorParameters<typeof TerminalManager>[0]['ptyModule'], jobs, stats: () => ({ maxInWindow, during: [...during], ended: [...ended] }) };
  }
  async function managerWith(n: number) {
    const t = testApp(), dir = tmpDir('aos-termlist-');
    const rootId = `project:${(await call(t.app, 'POST', '/api/projects', { name: 'List', kind: 'code', rootPath: dir })).json.id}`;
    const list = nativeList();
    const m = new TerminalManager({ dataDir: t.config.dataDir, files: t.ctx.files, jobs: list.jobs, ptyModule: list.mod });
    if (!(await m.availability()).ok) return undefined; // no PowerShell to name as the shell
    const recs = [];
    for (let i = 0; i < n; i++) recs.push(await m.create({ root: rootId, path: '' }));
    return { m, recs, list, rootId };
  }

  it.runIf(windows)('the real node-pty reports a shell\'s exit through the agent\'s _$onProcessExit, looked up at the call (what the manager watches)', () => {
    const { WindowsPtyAgent } = createRequire(import.meta.url)('node-pty/lib/windowsPtyAgent') as { WindowsPtyAgent: { prototype: Record<string, unknown> } };
    expect(typeof WindowsPtyAgent.prototype._$onProcessExit).toBe('function');
    expect(String(WindowsPtyAgent)).toContain('_this._$onProcessExit(c)');
  });

  it('Quit ends its sessions one after another: no two shells in node-pty\'s exit path at once, and no backend call inside one', async () => {
    const s = await managerWith(3);
    if (!s) return;
    await s.m.stop();
    expect(s.list.stats().ended).toHaveLength(3);
    expect(s.list.stats().maxInWindow).toBe(1);
    expect(s.list.stats().during).toEqual([]);
    for (const r of s.recs) expect(s.m.get(r.id)).toMatchObject({ live: false, endedReason: 'service-stopped' });
  });

  it('End session on two sessions at once, then a resize and a new session while they end: each waits its turn', async () => {
    const s = await managerWith(3);
    if (!s) return;
    const [a, b, c] = s.recs as [{ id: string }, { id: string }, { id: string }];
    s.m.attach(c.id, { id: 'v', send: () => undefined });
    s.m.end(a.id);
    s.m.end(b.id);
    // while the first shell is in its exit path
    await new Promise((r) => setTimeout(r, WINDOW_MS / 3));
    s.m.resize(c.id, 'v', 120, 40);
    const d = await s.m.create({ root: s.rootId, path: '' });
    await waitFor(() => (!s.m.get(a.id)?.live && !s.m.get(b.id)?.live) || undefined, 5000);
    expect(s.list.stats().ended).toHaveLength(2);
    expect(s.list.stats().maxInWindow).toBe(1);
    expect(s.list.stats().during).toEqual([]);
    expect(s.m.get(d.id)).toMatchObject({ live: true });
    await s.m.stop();
    expect(s.list.stats().maxInWindow).toBe(1);
    expect(s.list.stats().during).toEqual([]);
  });
});

/** A stand-in pty (no process): output is pushed by the test. */
function fakePty() {
  const ptys: Array<{ emit(d: string): void; exit(code: number): void }> = [];
  const mod = {
    spawn: () => {
      let onData: (d: string) => void = () => undefined, onExit: (e: { exitCode: number }) => void = () => undefined;
      const p = { pid: 999_999, onData: (cb: (d: string) => void) => { onData = cb; return { dispose() {} }; }, onExit: (cb: (e: { exitCode: number }) => void) => { onExit = cb; return { dispose() {} }; }, write() {}, resize() {}, kill() { onExit({ exitCode: 1 }); } } as unknown as IPty;
      ptys.push({ emit: (d) => onData(d), exit: (code) => onExit({ exitCode: code }) });
      return p;
    },
  };
  return { mod: mod as unknown as ConstructorParameters<typeof TerminalManager>[0]['ptyModule'], ptys };
}

describe('a slow view (Herdr H5 backlog bound)', () => {
  it('a view that stops reading is held at the bound and repainted from the scrollback once it drains; a reading view gets everything', async () => {
    const t = testApp();
    const dir = tmpDir('aos-termlag-');
    const rootId = `project:${(await call(t.app, 'POST', '/api/projects', { name: 'Lag', kind: 'code', rootPath: dir })).json.id}`;
    const { mod, ptys } = fakePty();
    const m = new TerminalManager({ dataDir: t.config.dataDir, files: t.ctx.files, jobs: null, ptyModule: mod });
    const avail = await m.availability();
    if (!avail.ok) return; // no PowerShell to name as the shell: nothing to check here
    const rec = await m.create({ root: rootId, path: '' });
    // the stalled view's socket holds everything it was sent until it is drained
    let held = 0, maxHeld = 0, drained = false;
    const stalled: TerminalServerMessage[] = [], reading: TerminalServerMessage[] = [];
    const size = (msg: TerminalServerMessage) => JSON.stringify(msg).length;
    m.attach(rec.id, { id: 'slow', send: (msg) => { stalled.push(msg); if (!drained) { held += size(msg); maxHeld = Math.max(maxHeld, held); } }, buffered: () => (drained ? 0 : held) });
    let readBytes = 0;
    m.attach(rec.id, { id: 'fast', send: (msg) => { reading.push(msg); if (msg.t === 'out') readBytes += msg.d.length; }, buffered: () => 0 });
    const line = `${'x'.repeat(1023)}\n`, chunk = line.repeat(64); // 64 KiB per burst
    let emitted = 0;
    for (let i = 0; i < 320; i++) { // 20 MiB in all
      ptys[0]!.emit(chunk);
      emitted += chunk.length;
      await new Promise((r) => setTimeout(r, 10)); // each burst is flushed (8 ms) before the next
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(readBytes).toBe(emitted);
    // held at the bound: never more than the bound plus one burst's message
    expect(maxHeld).toBeLessThanOrEqual(TERMINAL_LIMITS.backlogBytes + size({ t: 'out', d: chunk }));
    expect(maxHeld).toBeGreaterThan(TERMINAL_LIMITS.backlogBytes / 2);
    const outs = stalled.filter((x) => x.t === 'out').length;
    expect(outs).toBeLessThan(320);
    // drained: one fresh paint of the scrollback instead of the backlog, then live output again
    drained = true;
    const repaint = await waitFor(() => stalled.find((x, i) => i > 0 && x.t === 'init') as Extract<TerminalServerMessage, { t: 'init' }> | undefined, 3000);
    expect(repaint.scrollback.length).toBeLessThanOrEqual(TERMINAL_LIMITS.scrollbackChars);
    expect(repaint.scrollback.endsWith(line)).toBe(true);
    ptys[0]!.emit('after\n');
    await waitFor(() => stalled.find((x) => x.t === 'out' && x.d === 'after\n'), 2000);
    ptys[0]!.exit(0);
    expect(m.get(rec.id)).toMatchObject({ live: false, endedReason: 'exited' });
  }, 60_000);
});
