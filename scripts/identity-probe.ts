/**
 * A bounded probe of Windows process identity reads (open fault 1, 2026-11-23): the full check failed one process-starting
 * test in each run (kept-processes' restart settle, a Cursor stand-in's "Exact process creation time and executable could not
 * be persisted; input is withheld"), never the everyday check. This starts short-lived stand-in processes the way those tests
 * do and reads their identity the way the app does (the service's job broker, runtime-job.ts Inspect, through
 * windows-process.ts and owned-process.ts identify), beside a CPU load at the same below-normal priority as the full check,
 * and records every read: how long it took, what came back, and on a failure what Windows itself says of that process
 * (a second helper's own OpenProcess, GetProcessTimes, QueryFullProcessImageName, WaitForSingleObject and GetExitCodeProcess,
 * each with its Win32 error, and which program a snapshot says holds the number now).
 *
 *   node scripts/job.mjs run --class exclusive --label "<who>: identity probe" --minutes 12 -- npx tsx scripts/identity-probe.ts --out <file.jsonl>
 *
 * Scenarios. A, Cursor-like: a stand-in that writes a line and exits by itself after 0 to 400 ms, owned and identified exactly as
 * an adapter does it (ownedProcess own, then identify). B, the restart settle: a detached sleeper and a process that has
 * already ended, settled as KeptProcesses.byIdentity does (look, end, look), then the ended one's number looked at for a
 * second (is it reused, and by what). C, once: what the broker answers for an ended process something still holds, and for a
 * number held by a system process (nothing is ended there: a look only).
 *
 * Caps (the owner's PC, where an uncapped probe once locked everything up). Worst case, worked out before it runs:
 * - At most 8 processes of its own alive at once: the broker and the diagnostic helper (each a PowerShell with its console
 *   host, and Add-Type's compiler while it starts, one helper at a time), and at most two stand-ins (scenario B: a detached
 *   sleeper, no console host, and one with its console host). The load is worker threads inside this process, not processes.
 *   No read falls back to a one-shot PowerShell here (the broker's silence is recorded instead), so nothing else starts.
 *   Each round's tree (a snapshot of this process's descendants) is recorded, with the largest seen.
 * - At most 400 process starts in all, counted before each start: 4 for a helper (PowerShell, console host, compiler, its
 *   resource tool), 2 for a stand-in with a console, 1 for a detached one. The next start past the total is not made.
 * - A hard limit (--minutes, at most 10): a watchdog thread of its own ends this process at that time whatever the main thread
 *   is doing; Windows then ends its non-detached children with it (libuv's job), and a detached sleeper ends by itself within
 *   20 s. New work stops 20 s before the limit. The job wrapper's own limit (job.mjs --minutes 12) is the second fence.
 * - Below-normal priority (this process; its children inherit it), as the full check runs.
 * - It stops at once if free memory falls under 10 GiB (the watchdog looks every quarter second).
 * Only processes it started are ended, by the handle Node holds or by their exact identity through the broker; nothing by name.
 * No GPU, no network, no data folder, no credential.
 *
 * Options: --out <file> (JSON lines; default beside TEMP); --minutes <1..10> (default 9); --load-threads <0..64> (default 32,
 * busy threads at below-normal priority); --rounds <n> (default 60); --block-ms <n> (default 0: after each stand-in starts, this
 * thread is kept busy that long before it asks the broker anything, as a busy test worker's thread is); --scenarios <A,B,C>;
 * --lives <ms,ms,...> (scenario A's stand-in lifetimes, taken in turn; default 0,25,50,100,200,400).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fences } from './probe-fences.js';
import { runtimeJobs } from '../server/agents/managed/runtime-job.js';
import { inspectWindowsProcess, type ProcessObservation } from '../server/agents/managed/windows-process.js';
import { ownedProcess } from '../server/agents/managed/owned-process.js';
import type { OwnedProcessIdentity } from '../shared/unified.js';

const argv = process.argv.slice(2);
const opt = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const num = (name: string, fallback: number, min: number, max: number) => { const v = Number(opt(name)); return Number.isFinite(v) && opt(name) !== undefined ? Math.max(min, Math.min(max, v)) : fallback; };
const MINUTES = num('minutes', 9, 1, 10), THREADS = num('load-threads', 32, 0, 64), ROUNDS = num('rounds', 60, 1, 200), BLOCK_MS = num('block-ms', 0, 0, 2000);
const SCENARIOS = new Set((opt('scenarios') ?? 'A,B,C').split(',').map((s) => s.trim().toUpperCase()));
const OUT = path.resolve(opt('out') ?? path.join(os.tmpdir(), `aos-identity-probe-${Date.now()}.jsonl`));
const COST = { helper: 4, console: 2, detached: 1 } as const;
const NODE = fs.realpathSync.native(process.execPath);

if (process.platform !== 'win32') { console.error('Windows only.'); process.exit(2); }
// ---- the fences (probe-fences.ts: priority, watchdog, the total of starts, the load) ----
const fence = fences({ minutes: MINUTES, threads: THREADS });
const need = (cost: number) => fence.need(cost);
const live = new Set<ChildProcess>();

const out = fs.openSync(OUT, 'a');
const write = (x: object) => fs.writeSync(out, JSON.stringify(x) + '\n');
const ms = (t0: number) => Math.round((performance.now() - t0) * 10) / 10;
const busy = (n: number) => { const until = performance.now() + n; while (performance.now() < until) { /* a busy thread, as a test worker's */ } };
const sleep = (n: number) => new Promise((resolve) => setTimeout(resolve, n));

// ---- every broker read, timed; the broker's silence is recorded and never sent to a one-shot PowerShell ----
type Read = { at: number; pid: number; expected: boolean; end: boolean; ms: number; state: string; identity: boolean };
let reads: Read[] = [];
const allReads: Read[] = [];
const original = runtimeJobs.inspect.bind(runtimeJobs);
runtimeJobs.inspect = async (pid: number, expected?: OwnedProcessIdentity, end = false): Promise<ProcessObservation | undefined> => {
  const t = performance.now(), value = await original(pid, expected, end);
  const read: Read = { at: Math.round(t), pid, expected: !!expected, end, ms: Math.round((performance.now() - t) * 10) / 10, state: value?.state ?? 'no answer', identity: !!value?.identity };
  reads.push(read); allReads.push(read);
  return value ?? { state: 'inaccessible', detail: 'The broker did not answer (probe: the app would ask a one-shot PowerShell here).' };
};

// ---- the diagnostic helper: what Windows says of a number, step by step, with each Win32 error ----
const DIAG = String.raw`
using System; using System.Collections.Generic; using System.Globalization; using System.Runtime.InteropServices; using System.Text; using System.Diagnostics;
public static class AOSIdentityProbe {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr h, out long c, out long e, out long k, out long u);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr h, uint flags, StringBuilder name, ref uint size);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct PE { public uint dwSize; public uint cntUsage; public uint pid; public IntPtr heap; public uint module; public uint threads; public uint parent; public int pri; public uint flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string exe; }
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, EntryPoint="Process32FirstW")] static extern bool First(IntPtr s, ref PE e);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, EntryPoint="Process32NextW")] static extern bool Next(IntPtr s, ref PE e);
  static readonly Dictionary<uint, IntPtr> Held = new Dictionary<uint, IntPtr>();
  static string Q(string s) { if (s == null) return "null"; var b = new StringBuilder("\""); foreach (char c in s) { if (c == '"' || c == '\\') b.Append('\\').Append(c); else if (c < 32) b.Append("\\u").Append(((int)c).ToString("x4")); else b.Append(c); } return b.Append('"').ToString(); }
  static List<PE> Snap() { var list = new List<PE>(); IntPtr s = CreateToolhelp32Snapshot(2, 0); if (s == IntPtr.Zero || s == new IntPtr(-1)) return list; try { var e = new PE(); e.dwSize = (uint)Marshal.SizeOf(typeof(PE)); if (First(s, ref e)) do { list.Add(e); } while (Next(s, ref e)); } finally { CloseHandle(s); } return list; }
  public static string Look(uint pid) {
    var sw = Stopwatch.StartNew(); var b = new StringBuilder("{\"pid\":" + pid);
    IntPtr h = OpenProcess(0x1000 | 0x100000, false, pid);
    if (h == IntPtr.Zero) b.Append(",\"openErr\":" + Marshal.GetLastWin32Error());
    else {
      try {
        long c, e, k, u; if (GetProcessTimes(h, out c, out e, out k, out u)) b.Append(",\"created\":\"" + c + "\""); else b.Append(",\"timesErr\":" + Marshal.GetLastWin32Error());
        var sb = new StringBuilder(32768); uint n = 32768; if (QueryFullProcessImageName(h, 0, sb, ref n)) b.Append(",\"image\":" + Q(sb.ToString())); else b.Append(",\"imageErr\":" + Marshal.GetLastWin32Error());
        b.Append(",\"wait\":" + WaitForSingleObject(h, 0));
        uint code; if (GetExitCodeProcess(h, out code)) b.Append(",\"exitCode\":" + code); else b.Append(",\"exitErr\":" + Marshal.GetLastWin32Error());
      } finally { CloseHandle(h); }
    }
    foreach (var p in Snap()) if (p.pid == pid) { b.Append(",\"snapExe\":" + Q(p.exe) + ",\"snapParent\":" + p.parent); break; }
    return b.Append(",\"ms\":" + sw.Elapsed.TotalMilliseconds.ToString("F1", CultureInfo.InvariantCulture) + "}").ToString();
  }
  public static string Hold(uint pid) { IntPtr h = OpenProcess(0x1000 | 0x100000, false, pid); if (h == IntPtr.Zero) return "{\"held\":false,\"err\":" + Marshal.GetLastWin32Error() + "}"; Held[pid] = h; return "{\"held\":true}"; }
  public static string Release(uint pid) { IntPtr h; if (!Held.TryGetValue(pid, out h)) return "{\"released\":false}"; CloseHandle(h); Held.Remove(pid); return "{\"released\":true}"; }
  public static string Tree(uint root) {
    var all = Snap(); var set = new HashSet<uint>(); set.Add(root); var names = new List<string>(); bool grew = true;
    for (int pass = 0; grew && pass < 16; pass++) { grew = false; foreach (var p in all) if (p.pid != 0 && !set.Contains(p.pid) && set.Contains(p.parent)) { set.Add(p.pid); names.Add(Q(p.exe)); grew = true; } }
    return "{\"count\":" + names.Count + ",\"names\":[" + string.Join(",", names.ToArray()) + "]}";
  }
  public static string Find(string[] wanted) { var b = new List<string>(); foreach (var p in Snap()) foreach (var w in wanted) if (string.Equals(p.exe, w, StringComparison.OrdinalIgnoreCase)) b.Add("{\"pid\":" + p.pid + ",\"exe\":" + Q(p.exe) + "}"); return "[" + string.Join(",", b.ToArray()) + "]"; }
  public static void Run() {
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      string r;
      try {
        var parts = line.Split(' ');
        uint pid = parts.Length > 1 && parts[0] != "find" ? uint.Parse(parts[1], CultureInfo.InvariantCulture) : 0;
        switch (parts[0]) { case "look": r = Look(pid); break; case "hold": r = Hold(pid); break; case "release": r = Release(pid); break; case "tree": r = Tree(pid); break; case "find": var w = new string[parts.Length - 1]; Array.Copy(parts, 1, w, 0, w.Length); r = Find(w); break; default: r = "{\"error\":\"op\"}"; break; }
      } catch (Exception ex) { r = "{\"error\":" + Q(ex.GetType().Name) + "}"; }
      Console.Out.WriteLine(r); Console.Out.Flush();
    }
  }
}`;
const DIAG_LOOP = String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -TypeDefinition $env:AOS_PROBE_SOURCE
[AOSIdentityProbe]::Run()`;
let diag: ChildProcessWithoutNullStreams | undefined;
const waiting: Array<(line: string) => void> = [];
async function ask(line: string): Promise<any> {
  if (!diag) return { error: 'no helper' };
  const answer = new Promise<string>((resolve) => { waiting.push(resolve); });
  diag.stdin.write(line + '\n');
  const text = await Promise.race([answer, sleep(10_000).then(() => '{"error":"the helper did not answer in 10 s"}')]);
  try { return JSON.parse(text); } catch { return { error: 'unreadable', text: text.slice(0, 200) }; }
}
async function startDiag(): Promise<number> {
  const t = performance.now();
  const env: NodeJS.ProcessEnv = { AOS_PROBE_SOURCE: DIAG };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA']) if (process.env[key]) env[key] = process.env[key];
  const exe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  diag = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(DIAG_LOOP, 'utf16le').toString('base64')], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  live.add(diag); diag.once('close', () => { live.delete(diag!); diag = undefined; });
  diag.stderr.resume(); diag.stdout.setEncoding('utf8');
  let buffer = '';
  diag.stdout.on('data', (chunk: string) => { buffer += chunk; for (let i; (i = buffer.indexOf('\n')) >= 0;) { const line = buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1); if (line) waiting.shift()?.(line); } });
  const first = await Promise.race([ask(`tree ${process.pid}`), sleep(60_000).then(() => ({ error: 'not ready in 60 s' }))]);
  if (first?.error) throw new Error(`The diagnostic helper did not start: ${first.error}`);
  return ms(t);
}

// ---- the load (busy threads in this process), the machine's busy share and this thread's timer lag: probe-fences.ts ----
const lag = () => fence.lag();

const closeOf = (child: ChildProcess, limit: number) => new Promise<boolean>((resolve) => { if (child.exitCode !== null || child.signalCode !== null) { if (!live.has(child)) return resolve(true); } const timer = setTimeout(() => resolve(false), limit); child.once('close', () => { clearTimeout(timer); resolve(true); }); });

// ---- A: a stand-in that ends by itself, owned and identified as an adapter does it ----
const LIVES = (opt('lives') ?? '0,25,50,100,200,400').split(',').map(Number).filter((n) => Number.isFinite(n) && n >= 0 && n <= 2000);
async function scenarioA(round: number) {
  if (!need(COST.console)) return;
  const life = LIVES[round % LIVES.length]!;
  const t0 = performance.now();
  const child = spawn(NODE, ['-e', `process.stdout.write('init\\n');setTimeout(()=>process.exit(0),${life})`], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  live.add(child);
  const ev: Record<string, unknown> = { scenario: 'A', round, lifeMs: life, pid: child.pid, blockMs: BLOCK_MS };
  child.once('exit', () => { ev.exitSeenAt = ms(t0); });
  child.once('close', () => { ev.closeSeenAt = ms(t0); live.delete(child); });
  child.stdout.resume(); child.stderr.resume();
  if (BLOCK_MS) busy(BLOCK_MS);
  reads = [];
  const owned = ownedProcess(child, 4000, undefined, { jobs: runtimeJobs, key: `probe-a-${round}-${randomUUID()}`, executable: NODE });
  ev.ownAt = ms(t0); await owned.own(); ev.ownDoneAt = ms(t0); ev.job = owned.tree()?.job ?? 'none';
  ev.identifyAt = ms(t0);
  try { let recorded: OwnedProcessIdentity | undefined; await owned.identify((identity) => { recorded = identity; }); ev.outcome = recorded ? 'recorded' : 'returned without an identity (its close was seen first)'; }
  catch (error) { ev.outcome = 'refused'; ev.error = (error as Error).message; ev.closedWhenRefused = ev.closeSeenAt !== undefined; ev.windows = await ask(`look ${child.pid}`); }
  ev.identifyDoneAt = ms(t0); ev.reads = reads;
  ev.closed = await closeOf(child, 10_000);
  await owned.close().catch(() => undefined);
  ev.lagMs = lag();
  write(ev);
  return ev;
}

// ---- B: the restart settle (KeptProcesses.byIdentity: look, end, look), and an ended process's number afterwards ----
async function scenarioB(round: number) {
  if (!need(COST.detached + COST.console)) return;
  const t0 = performance.now(), ev: Record<string, unknown> = { scenario: 'B', round };
  const sleeper = spawn(NODE, ['-e', 'setTimeout(()=>{},20000)'], { stdio: 'ignore', detached: true, windowsHide: true }); sleeper.unref();
  live.add(sleeper); sleeper.once('close', () => live.delete(sleeper));
  reads = [];
  const idS = await inspectWindowsProcess(sleeper.pid!);
  ev.sleeper = { pid: sleeper.pid, state: idS.state };
  const gone = spawn(NODE, ['-e', '0'], { stdio: 'ignore', windowsHide: true });
  live.add(gone); gone.once('close', () => live.delete(gone));
  const idG = await inspectWindowsProcess(gone.pid!);
  const goneId: OwnedProcessIdentity = idG.identity ?? { pid: gone.pid!, createdAt: '1', executable: NODE };
  ev.gone = { pid: gone.pid, firstState: idG.state, identityRead: !!idG.identity };
  // the most of its own this probe has alive at once is now (helpers, the sleeper, and the ended one until its close)
  ev.tree = (await ask(`tree ${process.pid}`))?.count;
  await closeOf(gone, 10_000);
  ev.settleAt = ms(t0);
  if (idS.identity) {
    const look = await inspectWindowsProcess(sleeper.pid!, idS.identity, false);
    ev.look = look.state;
    if (look.state === 'same') {
      const t = performance.now(), end = await inspectWindowsProcess(sleeper.pid!, idS.identity, true);
      ev.end = { state: end.state, ms: ms(t) };
      if (end.state !== 'gone') {
        ev.endWindows = await ask(`look ${sleeper.pid}`);
        // how long until it is seen gone (as a later look would), at most 10 s
        for (let i = 0; i < 40; i++) { await sleep(250); const again = await inspectWindowsProcess(sleeper.pid!, idS.identity, false); if (again.state !== 'same') { ev.goneAfterEndMs = ms(t); ev.goneAs = again.state; break; } }
      }
    } else if (look.state !== 'gone') ev.lookWindows = await ask(`look ${sleeper.pid}`);
  }
  const look2 = await inspectWindowsProcess(goneId.pid, goneId, false);
  ev.goneLook = look2.state;
  if (look2.state !== 'gone' && look2.state !== 'reused') ev.goneWindows = await ask(`look ${goneId.pid}`);
  ev.settleDoneAt = ms(t0);
  // the ended process's number for a second: reused, and by what
  const seen: string[] = [];
  for (let i = 0; i < 10; i++) { await sleep(100); const again = await inspectWindowsProcess(goneId.pid, goneId, false); seen.push(again.state); if (again.state !== 'gone' && again.state !== 'reused' && !ev.reuseWindows) ev.reuseWindows = await ask(`look ${goneId.pid}`); }
  ev.goneNumberAfter = seen;
  ev.reads = reads;
  if (sleeper.exitCode === null && sleeper.signalCode === null) { sleeper.kill(); ev.sleeperKilledByHandle = true; }
  await closeOf(sleeper, 5_000);
  ev.lagMs = lag();
  write(ev);
  return ev;
}

// ---- C, once: an ended process something still holds, and numbers held by system processes (looks only) ----
async function scenarioC() {
  const system = await ask('find System smss.exe csrss.exe wininit.exe services.exe');
  for (const p of (Array.isArray(system) ? system : []).slice(0, 8)) {
    const fake: OwnedProcessIdentity = { pid: p.pid, createdAt: '1', executable: 'C:\\none\\recorded.exe' };
    const seen = await inspectWindowsProcess(p.pid, fake, false);
    write({ scenario: 'C', what: 'a recorded number now held by a system process', exe: p.exe, pid: p.pid, state: seen.state, windows: seen.state === 'reused' ? undefined : await ask(`look ${p.pid}`) });
  }
  for (let i = 0; i < 3; i++) {
    if (!need(COST.console)) return;
    const child = spawn(NODE, ['-e', 'setTimeout(()=>{},300)'], { stdio: 'ignore', windowsHide: true });
    live.add(child); child.once('close', () => live.delete(child));
    const held = await ask(`hold ${child.pid}`);
    const id = await inspectWindowsProcess(child.pid!);
    await closeOf(child, 10_000);
    const exact = id.identity ? await inspectWindowsProcess(child.pid!, id.identity, false) : undefined;
    const other = await inspectWindowsProcess(child.pid!, { pid: child.pid!, createdAt: '1', executable: NODE }, false);
    const bare = await inspectWindowsProcess(child.pid!);
    write({ scenario: 'C', what: 'an ended process whose handle is still held', pid: child.pid, held, whileRunning: id.state, withItsIdentity: exact?.state, withAnotherCreationTime: other.state, withNoIdentity: bare.state, windows: await ask(`look ${child.pid}`) });
    await ask(`release ${child.pid}`);
  }
}

async function main() {
  write({ probe: 'identity', at: new Date().toISOString(), pid: process.pid, minutes: MINUTES, loadThreads: THREADS, rounds: ROUNDS, blockMs: BLOCK_MS, scenarios: [...SCENARIOS], cpus: os.cpus().length, freeGiB: Math.round(os.freemem() / 2 ** 30 * 10) / 10, priority: fence.priority });
  if (!need(COST.helper)) return;
  const t = performance.now();
  const warm = await runtimeJobs.warm();
  write({ step: 'broker', ready: warm, ms: ms(t), unavailable: runtimeJobs.unavailable });
  if (!warm) { fence.stop ||= 'the broker did not start'; return; }
  if (!need(COST.helper)) return;
  write({ step: 'diagnostic helper', ms: await startDiag() });
  fence.startLoad();
  await sleep(1000);
  fence.cpuBusy(); lag();
  if (SCENARIOS.has('C')) await scenarioC();
  let maxTree = 0;
  for (let round = 0; round < ROUNDS && !fence.stop; round++) {
    if (SCENARIOS.has('A')) await scenarioA(round);
    if (fence.stop) break;
    const b = SCENARIOS.has('B') ? await scenarioB(round) : undefined;
    const tree = await ask(`tree ${process.pid}`);
    maxTree = Math.max(maxTree, tree?.count ?? 0, Number(b?.tree ?? 0));
    write({ step: 'round', round, cpuBusyPct: fence.cpuBusy(), tree: tree?.count, treeNames: tree?.names, starts: fence.starts, freeGiB: Math.round(os.freemem() / 2 ** 30 * 10) / 10 });
  }
  write({ step: 'end', stop: fence.stop || 'rounds done', starts: fence.starts, maxTree, reads: allReads.length, byState: allReads.reduce<Record<string, number>>((acc, r) => { acc[r.state] = (acc[r.state] ?? 0) + 1; return acc; }, {}), slowestReadMs: Math.max(0, ...allReads.map((r) => r.ms)), seconds: Math.round((Date.now() - fence.began) / 1000) });
}

void main().catch((error) => { write({ step: 'error', message: (error as Error).message }); }).finally(async () => {
  await fence.end();
  for (const child of live) if (child !== diag && child.exitCode === null && child.signalCode === null) child.kill();
  diag?.stdin.end();
  runtimeJobs.stop();
  fs.closeSync(out);
  console.log(`identity probe: ${fence.stop || 'rounds done'}; ${fence.starts} starts counted; results in ${OUT}`);
  setTimeout(() => process.exit(0), 2000).unref();
});
