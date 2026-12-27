import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { RuntimeJobs, reapAbandonedHelpers, type JobMember, type JobSnapshot } from '../agents/managed/runtime-job.js';
import { ownedProcess } from '../agents/managed/owned-process.js';

const windows = process.platform === 'win32';
// A stand-in Node runtime: on its first stdin line it starts one child that ends by itself after 20 s, and prints its pid.
const NODE_RUNTIME = "process.stdin.once('data',()=>{const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},20000)'],{stdio:'ignore'});process.stdout.write(c.pid+'\\n');});process.stdin.on('end',()=>process.exit(0))";
// The same, starting its child at once (before any job can attach).
const NODE_EAGER = "const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},20000)'],{stdio:'ignore'});process.stdout.write(c.pid+'\\n');process.stdin.resume();process.stdin.on('end',()=>process.exit(0))";

// Unit: which members a completed runtime's cleanup may end by itself.
describe('reapAbandonedHelpers', () => {
  const runtime = { pid: 100, createdAt: '1000', executable: 'C:\\codex\\codex.exe' };
  const helper = (pid: number, extra: Partial<JobMember> = {}): JobMember => ({ pid, createdAt: String(2000 + pid), executable: 'C:\\codex\\codex.exe', parent: 7, parentAlive: false, cpu: '0', role: 'fs-helper', appContainer: true, state: 'running', ...extra });
  const jobs = (snapshots: JobSnapshot[]) => {
    const ended: number[] = [];
    let call = 0;
    return { ended, members: async () => snapshots[Math.min(call++, snapshots.length - 1)]!, end: async (_key: string | undefined, m: { pid: number }) => { ended.push(m.pid); return 'gone' as const; } };
  };
  it('ends only orphaned, idle, exact Codex file helpers of the job and reports the rest', async () => {
    const members: JobMember[] = [
      { pid: 100, createdAt: '1000', executable: runtime.executable, role: 'runtime', state: 'running' },
      helper(1),
      helper(2, { parentAlive: true }),
      helper(3, { executable: 'C:\\elsewhere\\codex.exe' }),
      helper(4, { role: 'other' }),
      helper(5, { role: 'mxc-launcher' }),
      helper(6),
    ];
    const later = members.map(m => m.pid === 6 ? { ...m, cpu: '156250' } : m);
    const fake = jobs([{ attached: true, runtimeAlive: true, members }, { attached: true, runtimeAlive: true, members: later }]);
    const result = await reapAbandonedHelpers(fake, 'gen', runtime, 1);
    expect(fake.ended).toEqual([1]);
    expect(result.ended.map(e => [e.pid, e.ended?.by, e.ended?.result])).toEqual([[1, 'agentic-os', 'gone']]);
    expect(Object.fromEntries(result.blockers.map(b => [b.pid, b.reason]))).toEqual({
      2: 'its launcher is still running', 3: 'it runs a different executable than this runtime', 4: 'it is not a Codex file helper', 5: 'a Codex sandbox launcher is still running', 6: 'it is still using CPU',
    });
  });
  it('does nothing without an attached job', async () => {
    const fake = jobs([{ attached: false, members: [] }]);
    expect(await reapAbandonedHelpers(fake, 'gen', runtime, 1)).toEqual({ attached: false, ended: [], blockers: [] });
    expect(fake.ended).toEqual([]);
  });
});

// Regression with real processes (Windows): Codex 0.160's stranded file helper, reproduced with a compiled stand-in.
// runtime -> launcher (exits at once) -> helper (argv exactly --codex-run-as-fs-helper, inherits the runtime's pipes,
// sleeps forever). Before this change the runtime never closed and custody held the next turn.
// Herdr H1 (2026-11-06): `runtime detach` starts one child that holds none of the runtime's pipes, like a dev server an
// agent started on purpose. Caps: at most three processes per test (runtime, launcher or child, one helper), tests run
// one at a time, every child ends by itself within 60 s, and afterAll ends any survivor by its exact identity.
describe.runIf(windows)('runtime job ownership (real processes)', () => {
  let dir = '', exe = '';
  const jobs = new RuntimeJobs();
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-runtime-job-'));
    exe = path.join(dir, 'fakecodex.exe');
    const source = String.raw`
using System; using System.Diagnostics; using System.Runtime.InteropServices; using System.Text; using System.Threading;
public static class FakeCodex {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct SI { public int cb; public string r; public string d; public string t; public int x; public int y; public int xs; public int ys; public int xc; public int yc; public int fa; public int f; public short sw; public short cb2; public IntPtr r2; public IntPtr i; public IntPtr o; public IntPtr e; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr p; public IntPtr t; public int pid; public int tid; }
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref SI si, out PI pi);
  static void Start(string args, bool inherit) { var si = new SI(); si.cb = Marshal.SizeOf(si); PI pi; string self = Process.GetCurrentProcess().MainModule.FileName; if (!CreateProcess(self, new StringBuilder("\"" + self + "\" " + args), IntPtr.Zero, IntPtr.Zero, inherit, 0x08000000, IntPtr.Zero, null, ref si, out pi)) Environment.Exit(3); }
  public static int Main(string[] a) {
    if (a.Length == 1 && (a[0] == "--codex-run-as-fs-helper" || a[0] == "tool")) { Thread.Sleep(60000); return 0; }
    if (a.Length == 2 && a[0] == "launch") { Start(a[1] == "helper" ? "--codex-run-as-fs-helper" : "tool", true); return 0; }
    if (a.Length == 2 && a[0] == "runtime") {
      string line = Console.In.ReadLine();
      if (line == "go" && (a[1] == "detach" || a[1] == "detach-fail")) Start("tool", false);
      else if (line == "go" && a[1] != "clean" && a[1] != "fail") Start("launch " + a[1], true);
      while (Console.In.ReadLine() != null) { }
      return a[1].EndsWith("fail") ? 5 : 0;
    }
    return 2;
  }
}`;
    fs.writeFileSync(path.join(dir, 'fake.cs'), source);
    const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -TypeDefinition ([IO.File]::ReadAllText('${path.join(dir, 'fake.cs')}')) -OutputAssembly '${exe}' -OutputType ConsoleApplication`], { windowsHide: true, timeout: 120_000 });
  }, 150_000);
  // Survivors this file left running on purpose (a normal finish ends nothing), ended here by their exact identity.
  const survivors: Array<{ pid: number; createdAt: string }> = [];
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  afterAll(async () => {
    for (const s of survivors) if ((await jobs.describe(s.pid))?.createdAt === s.createdAt) { try { process.kill(s.pid); } catch { /* already gone */ } }
    jobs.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a helper may still hold the folder briefly */ }
  }, 30_000);
  const childOf = async (key: string) => (await jobs.members(key)).members.find(m => m.role === 'other' && !!m.executable && path.resolve(m.executable).toLowerCase() === path.resolve(exe).toLowerCase());

  const run = async (mode: 'helper' | 'tool' | 'clean' | 'detach' | 'detach-fail' | 'fail', key = randomUUID()) => {
    const child = spawn(exe, ['runtime', mode], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    child.stdout.resume(); child.stderr.resume();
    const owned = ownedProcess(child, 6000, undefined, { jobs, key, executable: exe });
    await owned.own();
    child.stdin.write('go\n');
    await new Promise(resolve => setTimeout(resolve, 1500));
    return { child, owned, key };
  };

  it('ends the exact orphaned helper after a completed turn, then observes the runtime close by itself', async () => {
    const { owned } = await run('helper');
    expect(owned.tree()?.job).toBe('attached');
    await owned.close();
    expect(owned.isClosed()).toBe(true);
    expect(owned.cleanupCause()).toBe('helper-cleanup');
    const tree = owned.tree()!;
    expect(tree.helpers).toHaveLength(1);
    expect(tree.helpers![0]).toMatchObject({ role: 'fs-helper', parentAlive: false, ended: { by: 'agentic-os', result: 'gone' } });
    expect(path.resolve(tree.helpers![0]!.executable!).toLowerCase()).toBe(path.resolve(exe).toLowerCase());
    expect(tree.blockers ?? []).toEqual([]);
  }, 60_000);

  it('never ends a process that is not a Codex file helper; it stays a named blocker until the user ends it', async () => {
    const { owned } = await run('tool');
    await expect(owned.close()).rejects.toThrow(/unconfirmed/);
    const blocker = owned.tree()!.blockers![0]!;
    expect(blocker).toMatchObject({ role: 'other', reason: 'it is not a Codex file helper' });
    expect((await jobs.describe(blocker.pid))?.createdAt).toBe(blocker.createdAt);
    expect(await owned.endMember({ pid: blocker.pid, createdAt: blocker.createdAt, executable: blocker.executable! }, false)).toBe('gone');
    await owned.close();
    expect(owned.cleanupCause()).toBe('helper-cleanup');
    expect(owned.tree()!.helpers![0]).toMatchObject({ pid: blocker.pid, ended: { by: 'user', result: 'gone' } });
  }, 60_000);

  it('a runtime without leftovers closes cooperatively with nothing ended', async () => {
    const { owned } = await run('clean');
    await owned.close();
    expect(owned.cleanupCause()).toBe('cooperative');
    expect(owned.tree(), JSON.stringify(owned.tree())).toEqual({ job: 'attached', atExit: { live: 0, at: expect.any(String) } });
  }, 30_000);

  it('an unclean exit with nothing left: the job reads empty at exit', async () => {
    const { owned } = await run('fail');
    await owned.close();
    expect(owned.cleanupCause()).toBe('unexpected');
    expect(owned.tree()?.atExit).toMatchObject({ live: 0 });
  }, 30_000);

  it('a forced end (Stop of a runtime that cannot be interrupted) ends the runtime and the child it started, in one call', async () => {
    const { owned, key } = await run('detach');
    const started = await childOf(key);
    expect(started).toBeDefined();
    await owned.end();
    expect(owned.isClosed()).toBe(true);
    expect(owned.cleanupCause()).toBe('forced');
    expect(alive(started!.pid)).toBe(false);
  }, 30_000);

  it('a normal finish ends neither: the runtime exits by itself and the child it started keeps running', async () => {
    const { owned, key } = await run('detach');
    const started = (await childOf(key))!;
    survivors.push(started);
    await owned.close();
    expect(owned.cleanupCause()).toBe('cooperative');
    expect(alive(started.pid)).toBe(true);
    // The survivor is named in the exit evidence, so custody cannot read this job as empty.
    expect(owned.tree()?.atExit).toMatchObject({ live: 1, survivors: [{ pid: started.pid, createdAt: started.createdAt, reason: expect.stringMatching(/still running/) }] });
  }, 30_000);

  it('Stop of an interruptible runtime: once the runtime exits, what is left of its job ends with it', async () => {
    const { owned, key } = await run('detach');
    const started = (await childOf(key))!;
    jobs.force(key);
    await owned.close();
    expect(owned.cleanupCause()).toBe('cooperative');
    expect(alive(started.pid)).toBe(false);
    expect(owned.tree()?.atExit).toMatchObject({ live: 0 });
  }, 30_000);

  // A Node runtime (libuv, as Claude's and Cursor's are): the child it starts after the job attached is a member, so a
  // forced end ends it too. Two node processes; the child ends by itself after 20 s.
  it('a Node runtime\'s child started after the job attached is a member and ends with a forced end', async () => {
    const node = fs.realpathSync.native(process.execPath);
    const child = spawn(process.execPath, ['-e', NODE_RUNTIME], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.resume();
    const key = randomUUID(), owned = ownedProcess(child, 6000, undefined, { jobs, key, executable: node });
    await owned.own();
    child.stdin.write('go\n');
    for (let i = 0; i < 100 && !out.includes('\n'); i++) await new Promise(resolve => setTimeout(resolve, 50));
    const grandchild = Number(out.trim());
    expect((await jobs.members(key)).members.some(m => m.pid === grandchild)).toBe(true);
    await owned.end();
    expect(alive(grandchild)).toBe(false);
  }, 30_000);

  // The attach window: a Node runtime that starts a child at once, before its job attaches. Own() adopts it by parent
  // chain, so it is a member and ends with the job. Two node processes; the child ends by itself after 20 s.
  it('a child the runtime started before its job attached is adopted and ends with a forced end', async () => {
    const node = fs.realpathSync.native(process.execPath);
    const child = spawn(process.execPath, ['-e', NODE_EAGER], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.resume();
    for (let i = 0; i < 100 && !out.includes('\n'); i++) await new Promise(resolve => setTimeout(resolve, 50));
    const early = Number(out.trim());
    const key = randomUUID(), owned = ownedProcess(child, 6000, undefined, { jobs, key, executable: node });
    await owned.own();
    expect((await jobs.members(key)).members.some(m => m.pid === early)).toBe(true);
    expect(await owned.adopt()).toEqual({ adopted: 0, missed: 0 });
    await owned.end();
    expect(alive(early)).toBe(false);
  }, 30_000);

  it('a child that is not this service\'s own fresh child is never adopted', async () => {
    const child = spawn(exe, ['runtime', 'clean'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    expect(await jobs.own(randomUUID(), child.pid!, exe, process.pid + 1)).toBeUndefined();
    expect(await jobs.own(randomUUID(), child.pid!, path.join(dir, 'other.exe'))).toBeUndefined();
    child.stdin.end();
    await new Promise(resolve => child.once('close', resolve));
  }, 30_000);
});
