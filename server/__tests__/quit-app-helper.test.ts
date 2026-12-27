import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { tmpDir } from './helpers.js';
import { pageProof } from '../lib/page-key.js';
// @ts-expect-error plain JavaScript script, not part of the server build
import { runHelper } from '../../scripts/release-restart.mjs';

/**
 * The two tracked app helpers of install --restart (upgrade plan 1.5): scripts/quit-app.ps1 and scripts/open-app.ps1,
 * run in Windows PowerShell as the install runs them. Never against the real app. The quit request goes to a stand-in
 * window this file starts: a PowerShell process that owns a top-level window, never shown, under a title made for the
 * test, and that ends when the window is asked to end the session, as the app quits. Every call names that process by
 * its PID or by that title, and a port of the test's own. The leftover mode is tried on stand-in processes run from a
 * copy of node.exe under a name and folder of the test's own, so no other process on the PC has that executable path.
 * Each stand-in ends by itself within a minute and is ended by its PID at the end of its test if it is still there.
 */
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const QUIT = path.join(repo, 'scripts', 'quit-app.ps1'), OPEN = path.join(repo, 'scripts', 'open-app.ps1');
const POWERSHELL = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Whether a process this test started still runs, by its own handle: never by its number, which Windows hands out again. */
const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;
/** Waits up to ms for a process this test started to end, by its handle; true once it has. */
const ended = (child: ChildProcess, ms = 15_000): Promise<boolean> =>
  !running(child) ? Promise.resolve(true) : new Promise((resolve) => { const t = setTimeout(() => resolve(false), ms); child.once('exit', () => { clearTimeout(t); resolve(true); }); });

// -BusySeconds: its window's thread is held that long just after it is ready ("busy-from" when it begins), as a window on a
// busy PC can be when it is asked: it answers nothing meanwhile. -Popout: a second window with the same title, on a thread
// of its own, that answers the request at once and does not quit (as the app's workspace windows carry its title too).
const WINDOW = `
param([string]$Title, [int]$LifeSeconds = 60, [switch]$Stubborn, [int]$BusySeconds = 0, [switch]$Popout)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System; using System.Windows.Forms;
public class AosStandInWindow : Form {
  public bool Stubborn;
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x0011) { m.Result = (IntPtr)1; if (!Stubborn) BeginInvoke(new Action(delegate { Application.ExitThread(); })); return; }
    base.WndProc(ref m);
  }
}
public class AosPopout : Form {
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x0011) { m.Result = (IntPtr)1; return; }
    base.WndProc(ref m);
  }
  public static void Start(string title) {
    var ready = new System.Threading.ManualResetEvent(false);
    var t = new System.Threading.Thread(() => { var f = new AosPopout(); f.Text = title; f.ShowInTaskbar = false; var h = f.Handle; ready.Set(); Application.Run(); });
    t.IsBackground = true; t.SetApartmentState(System.Threading.ApartmentState.STA); t.Start(); ready.WaitOne(10000);
  }
}
'@
if ($Popout) { [AosPopout]::Start($Title) }
$form = New-Object AosStandInWindow
$form.Text = $Title
$form.ShowInTaskbar = $false
$form.Stubborn = [bool]$Stubborn
$null = $form.Handle
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = $LifeSeconds * 1000
$timer.add_Tick({ [System.Windows.Forms.Application]::ExitThread() })
$timer.Start()
if ($BusySeconds -gt 0) {
  $busy = New-Object System.Windows.Forms.Timer
  $busy.Interval = 200
  $busy.add_Tick({ $busy.Stop(); [Console]::Out.WriteLine('busy-from'); [Console]::Out.Flush(); [System.Threading.Thread]::Sleep($BusySeconds * 1000) })
  $busy.Start()
}
[Console]::Out.WriteLine("ready $PID")
[Console]::Out.Flush()
[System.Windows.Forms.Application]::Run()
`;

const children: ChildProcess[] = [];
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const gone = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await gone;
  }
});

interface Answer { code: number | null; out: string; result?: { result: string; pids: number[]; message: string } }
/** One of the helpers in Windows PowerShell, with a time limit; its last line is its own account of what it did. */
function powershell(file: string, args: string[]): Promise<Answer> {
  return new Promise((resolve) => {
    const child = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: process.env });
    children.push(child);
    let out = '';
    child.stdout!.on('data', (d) => { out += d; });
    child.stderr!.on('data', (d) => { out += d; });
    const limit = setTimeout(() => child.kill(), 100_000);
    child.once('exit', (code) => {
      clearTimeout(limit);
      setTimeout(() => { const last = out.trim().split(/\r?\n/).pop() ?? ''; let result; try { result = JSON.parse(last); } catch { result = undefined; } resolve({ code, out: out.trim(), result }); }, 100);
    });
  });
}
/** quit-app.ps1, only ever aimed at a stand-in: a port of the test's own, and a PID, a test title or an executable of the test's own. */
function quit(args: string[]): Promise<Answer> {
  const value = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const port = Number(value('-Port'));
  if (!port || (port >= 4870 && port <= 4880)) throw new Error('a test names a port of its own');
  if (!value('-ProcessId') && !value('-Title')?.startsWith('AOS quit-helper stand-in ') && !(args.includes('-Leftover') && value('-Executable')?.startsWith(os.tmpdir()))) throw new Error('a test names its own stand-in');
  // never the repository's data folder and its page key: a folder of the test's own unless the test names one
  return powershell(QUIT, args.includes('-DataDir') ? args : [...args, '-DataDir', tmpDir('aos-quit-nodata-')]);
}
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
/** A stand-in window in a process of its own. Resolves once the window exists (with -BusySeconds, once it is busy). */
async function standInWindow(extra: string[] = []): Promise<{ pid: number; title: string; base: string[]; child: ChildProcess }> {
  const script = path.join(tmpDir('aos-quit-'), 'window.ps1'), title = `AOS quit-helper stand-in ${randomUUID()}`;
  fs.writeFileSync(script, WINDOW);
  const child = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Title', title, ...extra], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: process.env });
  children.push(child);
  const busy = extra.includes('-BusySeconds');
  const pid = await new Promise<number>((resolve, reject) => {
    let out = '';
    const limit = setTimeout(() => reject(new Error(`the stand-in window did not appear: ${out}`)), 45_000);
    const read = (d: Buffer) => { out += d; const m = /ready (\d+)/.exec(out); if (m && (!busy || out.includes('busy-from'))) { clearTimeout(limit); resolve(Number(m[1])); } };
    child.stdout!.on('data', read);
    child.stderr!.on('data', read);
  });
  return { pid, title, base: ['-Executable', POWERSHELL, '-Title', title], child };
}
/**
 * A stand-in service as the app is since 2026-11-10 (security review H1 and H2): it answers the proof under `proves`, and
 * whether work is running only to the page key's cookie for `holds`. It records every cookie it was sent.
 */
async function keyedService(holds: string, proves: string): Promise<{ port: number; cookies: string[] }> {
  const cookies: string[] = [];
  let port = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.headers.cookie) cookies.push(req.headers.cookie);
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/api/page/proof') return send(200, { proof: pageProof(proves, port, url.searchParams.get('nonce') ?? '') });
    if (url.pathname === '/api/managed/status') return req.headers.cookie === `aos-page-${port}=${holds}` ? send(200, { sessions: [{ execution: 'idle' }] }) : send(403, { error: 'stand-in: the page key is needed' });
    send(404, {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  port = (server.address() as net.AddressInfo).port;
  return { port, cookies };
}
/** A stand-in service that answers /api/managed/status with these sessions. */
async function service(sessions: Array<{ execution: string }>): Promise<number> {
  const server = http.createServer((req, res) => { res.writeHead(req.url === '/api/managed/status' ? 200 : 404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ sessions })); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return (server.address() as net.AddressInfo).port;
}

describe.skipIf(process.platform !== 'win32')('scripts/quit-app.ps1: the quit request', () => {
  it('finds the one process by its PID or by its executable and window title, and refuses, sending nothing, unless it is that app and it is idle', async () => {
    const w = await standInWindow(), closed = String(await freePort());
    // found both ways, and with -DryRun nothing is sent
    const byPid = await quit(['-ProcessId', String(w.pid), ...w.base, '-Port', closed, '-Force', '-DryRun']);
    expect(byPid).toMatchObject({ code: 0, result: { result: 'dry-run', pids: [w.pid] } });
    expect(byPid.result!.message).toMatch(new RegExp(`^Would ask PID ${w.pid} \\(.+powershell\\.exe\\) to quit through 1 window\\(s\\) titled '${w.title}'\\.$`, 'i'));
    expect(await quit([...w.base, '-Port', closed, '-Force', '-DryRun'])).toMatchObject({ code: 0, result: { result: 'dry-run', pids: [w.pid] } });
    // not that executable; not that window; a service that does not answer; a service with a session at work
    const other = await quit(['-ProcessId', String(w.pid), '-Executable', 'C:\\Nowhere\\Agentic OS.exe', '-Title', w.title, '-Port', closed, '-Force']);
    expect(other).toMatchObject({ code: 3, result: { result: 'refused', pids: [w.pid] } });
    expect(other.result!.message).toMatch(/^PID \d+ is .+powershell\.exe, not C:\\Nowhere\\Agentic OS\.exe; nothing sent\.$/i);
    expect(await quit(['-ProcessId', String(w.pid), '-Executable', POWERSHELL, '-Title', `${w.title} (another)`, '-Port', closed, '-Force'])).toMatchObject({ code: 3, result: { result: 'refused', message: `No window titled '${w.title} (another)' belongs to PID ${w.pid}; nothing sent.` } });
    const unasked = await quit(['-ProcessId', String(w.pid), ...w.base, '-Port', closed]);
    expect(unasked).toMatchObject({ code: 3, result: { result: 'refused' } });
    expect(unasked.result!.message).toMatch(new RegExp(`^The service on port ${closed} did not say whether work is running \\(.+\\); nothing sent\\. Use -Force only after deciding to quit it anyway\\.$`));
    const busy = String(await service([{ execution: 'idle' }, { execution: 'running' }, { execution: 'awaiting-approval' }]));
    expect(await quit(['-ProcessId', String(w.pid), ...w.base, '-Port', busy])).toMatchObject({ code: 3, result: { result: 'refused', message: '2 managed session(s) are working; nothing sent. Use -Force only after deciding to retain their custody.' } });
    // five refusals and two dry runs later it is still there
    expect(running(w.child)).toBe(true);

    // idle, and asked: the window gets the session-end request and the process leaves by itself. The wait is the helper's
    // limit, not a pause: it answers as soon as the window has gone (2026-11-11: 20 s was too little on a busy PC).
    const idle = String(await service([{ execution: 'idle' }]));
    const asked = await quit([...w.base, '-Port', idle, '-WaitSeconds', '45']);
    expect(asked).toMatchObject({ code: 0, result: { result: 'exited', pids: [w.pid], message: `Lattice Aspect (PID ${w.pid}) exited.` } });
    expect(await ended(w.child)).toBe(true);
    // and once it is gone there is nothing to ask, by PID or by title
    expect(await quit(['-ProcessId', String(w.pid), ...w.base, '-Port', idle])).toMatchObject({ code: 0, result: { result: 'not-running', message: `Process ${w.pid} is not running.` } });
    expect(await quit([...w.base, '-Port', idle])).toMatchObject({ code: 0, result: { result: 'not-running', pids: [] } });
  }, 240_000);

  // 2026-11-11: a request that waits 10 s for an answer is never received by a window busy for longer (measured), and the
  // helper used to wait out -WaitSeconds after it and say the app was "still running after it was asked to quit".
  it('asks again a window that is busy when it is asked, within the wait, and says so when no window took the request', async () => {
    const w = await standInWindow(['-BusySeconds', '12']), closed = String(await freePort());
    const asked = await quit(['-ProcessId', String(w.pid), ...w.base, '-Port', closed, '-Force', '-WaitSeconds', '45']);
    expect(asked).toMatchObject({ code: 0, result: { result: 'exited', pids: [w.pid] } });
    expect(await ended(w.child)).toBe(true);
    const deaf = await standInWindow(['-BusySeconds', '40']);
    const unanswered = await quit(['-ProcessId', String(deaf.pid), ...deaf.base, '-Port', closed, '-Force', '-WaitSeconds', '3']);
    expect(unanswered).toMatchObject({ code: 4, result: { result: 'still-running', pids: [deaf.pid], message: `Lattice Aspect (PID ${deaf.pid}) did not take the quit request: its window did not answer within 3 s (it may be busy or not responding). Nothing else was sent.` } });
    expect(running(deaf.child)).toBe(true);
  }, 180_000);

  // Review of 2026-11-11: the request was counted for the process, so a popout that took it ended the asking while the busy
  // main window, the one that quits the app, never got it. Each window is now asked until it takes it.
  it('asks each window until it takes the request: a popout that answers at once does not stand in for a busy main window', async () => {
    const w = await standInWindow(['-BusySeconds', '12', '-Popout']), closed = String(await freePort());
    const dry = await quit(['-ProcessId', String(w.pid), ...w.base, '-Port', closed, '-Force', '-DryRun']);
    expect(dry.result?.message).toMatch(/through 2 window\(s\) titled/);
    const asked = await quit(['-ProcessId', String(w.pid), ...w.base, '-Port', closed, '-Force', '-WaitSeconds', '45']);
    expect(asked).toMatchObject({ code: 0, result: { result: 'exited', pids: [w.pid] } });
    expect(await ended(w.child)).toBe(true);
  }, 180_000);

  it('asks whether work is running with the page key only once the service proved it holds it (security review H1 and H2)', async () => {
    const w = await standInWindow(), data = tmpDir('aos-quit-data-'), key = 'q'.repeat(43);
    fs.writeFileSync(path.join(data, 'page.key'), `${key}\n`);
    const proving = await keyedService(key, key), wrong = await keyedService(key, 'w'.repeat(43));
    const dry = await quit(['-ProcessId', String(w.pid), ...w.base, '-Port', String(proving.port), '-DataDir', data, '-DryRun']);
    expect(dry).toMatchObject({ code: 0, result: { result: 'dry-run', pids: [w.pid] } });
    expect(proving.cookies).toEqual([`aos-page-${proving.port}=${key}`]);
    // something on the port that cannot prove it is never sent the key, and the helper says so
    const refused = await quit(['-ProcessId', String(w.pid), ...w.base, '-Port', String(wrong.port), '-DataDir', data, '-DryRun']);
    expect(refused).toMatchObject({ code: 3, result: { result: 'refused', pids: [w.pid] } });
    expect(refused.result!.message).toMatch(/did not say whether work is running \(.+; it did not prove it holds the page key in .+, so the key was not sent\); nothing sent\./);
    expect(wrong.cookies).toEqual([]);
    expect(dry.out + refused.out).not.toContain(key);
    expect(pidAlive(w.pid)).toBe(true);
  }, 120_000);

  it('waits a limited time and says so when the app is still there, and install --restart reaches it with the same arguments', async () => {
    const w = await standInWindow(['-Stubborn']), closed = await freePort();
    // as release.mjs runs it: arguments by name, a switch for true, and the last line read as its account
    const dry = await runHelper(QUIT, { processId: w.pid, executable: POWERSHELL, title: w.title, port: closed, waitSeconds: 2, force: true, dryRun: true, leftover: false, startedAfter: undefined }, 60_000);
    expect(dry).toMatchObject({ code: 0, timedOut: false, result: { result: 'dry-run', pids: [w.pid] } });
    const asked = await runHelper(QUIT, { processId: w.pid, executable: POWERSHELL, title: w.title, port: closed, waitSeconds: 2, force: true }, 60_000);
    expect(asked).toMatchObject({ code: 4, timedOut: false, result: { result: 'still-running', pids: [w.pid], message: `Lattice Aspect (PID ${w.pid}) is still running 2 s after it was asked to quit (it may be showing a recovery prompt).` } });
    expect(running(w.child)).toBe(true);
    // a helper that runs over its limit is ended by the PID it was started with, and that is said. It is the helper
    // runner's child, not this test's, so it is told by a heartbeat (its file's time, moved while it runs) besides its number
    const dir = tmpDir('aos-quit-'), slow = path.join(dir, 'slow.mjs'), beat = path.join(dir, 'slow.beat');
    fs.writeFileSync(slow, `import fs from 'node:fs';\nconst beat = ${JSON.stringify(beat)};\nfs.writeFileSync(beat, '');\nsetInterval(() => { try { const t = new Date(); fs.utimesSync(beat, t, t); } catch { /* gone */ } }, 200);\nconsole.log('started ' + process.pid); setTimeout(() => {}, 30000);\n`);
    const over = await runHelper(slow, {}, 1500);
    expect(over).toMatchObject({ code: 124, timedOut: true });
    const pid = Number(/started (\d+)/.exec(over.out)![1]);
    const runs = () => { if (!pidAlive(pid)) return false; try { return Date.now() - fs.statSync(beat).mtimeMs < 10_000; } catch { return false; } };
    for (let i = 0; i < 200 && runs(); i++) await sleep(100);
    expect(runs()).toBe(false);
  }, 120_000);
});

describe.skipIf(process.platform !== 'win32')('scripts/quit-app.ps1 -Leftover: a start that never came up and has no window to ask', () => {
  it('ends, by PID, only what was started from that executable since the app was opened, and nothing while a service listens', async () => {
    // a copy of node.exe under a name of the test's own: no other process on this PC has this executable path
    const dir = tmpDir('aos-leftover-'), exe = path.join(dir, 'aos-stand-in-app.exe');
    fs.copyFileSync(process.execPath, exe);
    const standIn = () => { const child = spawn(exe, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true, env: process.env }); children.push(child); return child; };
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = String((server.address() as net.AddressInfo).port), base = ['-Leftover', '-Executable', exe, '-Port', port, '-WaitSeconds', '10'];
    const earlier = standIn();
    await sleep(300);
    const opened = new Date().toISOString();
    await sleep(100);
    const later = standIn(), laterPid = later.pid!;
    await sleep(300);

    // something listens on the service's port: a service that may hold the data folder is never ended from here
    expect(await quit([...base, '-StartedAfter', opened])).toMatchObject({ code: 3, result: { result: 'refused', pids: [laterPid] } });
    await new Promise((resolve) => server.close(resolve));
    // without the moment the app was opened there is nothing it may end
    expect(await quit(base)).toMatchObject({ code: 3, result: { result: 'refused', pids: [], message: `-StartedAfter must be the time the app was opened (it was ''); nothing was ended.` } });
    // only the one started since; the earlier one, the same executable, is not this command's
    expect(await quit([...base, '-StartedAfter', opened, '-DryRun'])).toMatchObject({ code: 0, result: { result: 'dry-run', pids: [laterPid] } });
    expect(await quit([...base, '-StartedAfter', new Date(Date.now() + 60_000).toISOString()])).toMatchObject({ code: 0, result: { result: 'not-running', pids: [] } });
    // by their handles, not their numbers
    expect([running(earlier), running(later)]).toEqual([true, true]);
    const endedLater = await quit([...base, '-StartedAfter', opened]);
    expect(endedLater).toMatchObject({ code: 0, result: { result: 'ended', pids: [laterPid], message: `Ended PID ${laterPid}: started since ${opened} from ${exe}, with no main window to ask and nothing listening on port ${port}.` } });
    expect(await ended(later)).toBe(true);
    expect(running(earlier)).toBe(true);
  }, 120_000);

  it('-Leftover -AllowListening ends a listening process only when every listener on -Port matches -Executable started >= -StartedAfter', async () => {
    const dir = tmpDir('aos-leftover-listen-'), exe = path.join(dir, 'aos-stand-in-listen.exe');
    fs.copyFileSync(process.execPath, exe);
    const foreignPort = await freePort();
    const foreignSrv = net.createServer((s) => s.destroy());
    await new Promise<void>((resolve) => foreignSrv.listen(foreignPort, '127.0.0.1', resolve));
    try {
      const opened1 = new Date().toISOString();
      await sleep(150);
      const bystander = spawn(exe, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true, env: process.env });
      children.push(bystander);
      await sleep(300);

      // Foreign listener (this test runner PID, different executable) on foreignPort MUST be refused even with -AllowListening!
      const refused = await quit(['-Leftover', '-AllowListening', '-Executable', exe, '-Port', String(foreignPort), '-WaitSeconds', '10', '-StartedAfter', opened1]);
      expect(refused).toMatchObject({ code: 3, result: { result: 'refused' } });
      expect(running(bystander)).toBe(true);
    } finally {
      await new Promise((resolve) => foreignSrv.close(resolve));
    }

    // Own listener: exact -Executable started >= -StartedAfter listening on ownPort MUST be ended cleanly.
    const ownPort = await freePort();
    const opened2 = new Date().toISOString();
    await sleep(150);
    const ownListener = spawn(
      exe,
      ['-e', `const net = require('node:net'); const s = net.createServer((c) => c.destroy()); s.listen(${ownPort}, '127.0.0.1'); setTimeout(() => {}, 60000);`],
      { stdio: 'ignore', windowsHide: true, env: process.env },
    );
    children.push(ownListener);
    const listenDeadline = Date.now() + 8_000;
    let listening = false;
    while (Date.now() < listenDeadline) {
      listening = await new Promise<boolean>((resolve) => {
        const sock = net.connect({ host: '127.0.0.1', port: ownPort });
        sock.once('connect', () => { sock.destroy(); resolve(true); });
        sock.once('error', () => { sock.destroy(); resolve(false); });
      });
      if (listening) break;
      await sleep(100);
    }
    expect(listening).toBe(true);

    const endedOwn = await quit(['-Leftover', '-AllowListening', '-Executable', exe, '-Port', String(ownPort), '-WaitSeconds', '10', '-StartedAfter', opened2]);
    expect(endedOwn).toMatchObject({ code: 0, result: { result: 'ended', pids: expect.arrayContaining([ownListener.pid!]) } });
    expect(await ended(ownListener)).toBe(true);
  }, 120_000);
});

describe.skipIf(process.platform !== 'win32')('scripts/open-app.ps1', () => {
  it('refuses, starting nothing, when the executable is not there, and otherwise hands it to Explorer', async () => {
    const missing = path.join(tmpDir('aos-open-'), 'Agentic OS.exe');
    const refused = await powershell(OPEN, ['-Executable', missing]);
    expect(refused.code).toBe(3);
    expect(refused.out).toBe(`Refused: ${missing} is not there; nothing was started.`);
    // the one line that opens it is the one the installs' notes give: detached, through Explorer, never as this process's child
    const script = fs.readFileSync(OPEN, 'utf8');
    expect(script).toContain('Start-Process explorer.exe -ArgumentList "`"$Executable`""');
    expect(script.match(/Start-Process/g)).toHaveLength(1);
  }, 60_000);
});

// The static checks of this helper ("the helpers end nothing by name") are in house-rules.test.ts, which always runs.
