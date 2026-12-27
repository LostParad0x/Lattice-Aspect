import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const electronExe = path.join(repoRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
const tscJs = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
const openAppScript = path.join(repoRoot, 'scripts', 'open-app.ps1');

// C1: Self-contained compiled desktop shell and stand-in repo created in beforeAll so this suite never
// depends on gitignored app-dist/ or dist/ (which are absent when scripts/check-isolated.mjs runs tests before build).
let shellRoot = '';
let desktopMainJs = '';
let goodRepoDir = '';

function createGoodStandInRepo(dir: string): void {
  fs.mkdirSync(path.join(dir, 'dist', 'client'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist', 'server', 'server'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'agentic-os', type: 'module' }) + '\n');
  fs.writeFileSync(path.join(dir, 'dist', 'client', 'index.html'), '<html><title>Lattice Aspect</title><body>ok</body></html>\n');
  fs.writeFileSync(
    path.join(dir, 'dist', 'server', 'server', 'config.js'),
    `export function loadConfig(opts) { return { repoRoot: opts.repoRoot, dataDir: opts.dataDir, port: opts.port }; }\n`,
  );
  fs.writeFileSync(
    path.join(dir, 'dist', 'server', 'server', 'start.js'),
    `import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
export async function startServer({ config }) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const keyFile = path.join(config.dataDir, 'page.key');
  const key = fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8').trim() : crypto.randomBytes(32).toString('base64url');
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, key + '\\n');
  const boot = crypto.randomUUID();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1:' + config.port);
    if (u.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (u.pathname === '/api/page/proof') {
      const n = u.searchParams.get('n') || '';
      const proof = crypto.createHmac('sha256', key).update(boot + ':' + n).digest('base64url');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ boot, proof }));
      return;
    }
    if (u.pathname.startsWith('/api/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Lattice Aspect</title></head><body>ok</body></html>');
  });
  await new Promise((resolve) => server.listen(config.port, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + config.port,
    stop: async () => { await new Promise((r) => server.close(() => r())); },
  };
}
`,
  );
}

beforeAll(() => {
  if (process.platform !== 'win32') return;
  shellRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-vis-shell-'));
  const outDir = path.join(shellRoot, 'app-dist');
  fs.writeFileSync(path.join(shellRoot, 'package.json'), JSON.stringify({ name: 'agentic-os', type: 'module' }) + '\n');
  fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(shellRoot, 'node_modules'), 'junction');
  const assetsSrc = path.join(repoRoot, 'desktop', 'assets');
  if (fs.existsSync(assetsSrc)) fs.cpSync(assetsSrc, path.join(shellRoot, 'desktop', 'assets'), { recursive: true });
  execFileSync(
    process.execPath,
    [tscJs, '-p', path.join(repoRoot, 'tsconfig.desktop.json'), '--outDir', outDir],
    { cwd: repoRoot, windowsHide: true },
  );
  desktopMainJs = path.join(outDir, 'desktop', 'main.js');
  goodRepoDir = path.join(shellRoot, 'good-repo');
  createGoodStandInRepo(goodRepoDir);
}, 60_000);

afterAll(() => {
  if (shellRoot) {
    try { fs.unlinkSync(path.join(shellRoot, 'node_modules')); } catch { /* ignore */ }
    try { fs.rmSync(shellRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

interface WinInfo {
  readonly hwnd: number;
  readonly cls: string;
  readonly title: string;
  readonly visible: boolean;
}

interface DesktopSnapshot {
  readonly desktop: string;
  readonly taskbarPresent: boolean;
  readonly createdTicks: string;
  readonly windows: WinInfo[];
}

interface TrackedProcess {
  readonly pid: number;
  readonly createdTicks?: string;
  readonly child?: ChildProcess;
}

const tempDirs: string[] = [];
const trackedProcs: TrackedProcess[] = [];

function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') { srv.close(); reject(new Error('No port')); return; }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

function runPsJson<T>(script: string, args: string[] = [], timeoutMs = 15_000): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-ps-'));
  const file = path.join(dir, 'run.ps1');
  try {
    fs.writeFileSync(file, script, 'utf8');
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, ...args],
      { encoding: 'utf8', timeout: timeoutMs, windowsHide: true },
    );
    if (res.status !== 0) {
      throw new Error(`PowerShell failed (exit ${res.status}): ${res.stderr || res.stdout}`);
    }
    const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
    return JSON.parse(lines[lines.length - 1]!) as T;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function currentDesktopName(): string {
  if (process.platform !== 'win32') return 'Default';
  const r = runPsJson<{ desktop: string }>(`
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class DeskNameHelper {
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint dwThreadId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);
  public static string Current() {
    IntPtr h = GetThreadDesktop(GetCurrentThreadId());
    uint need = 0;
    var sb = new StringBuilder(256);
    if (!GetUserObjectInformationW(h, 2, sb, (uint)(sb.Capacity * 2), out need)) return "";
    return sb.ToString();
  }
}
"@
[PSCustomObject]@{ desktop = [DeskNameHelper]::Current() } | ConvertTo-Json -Compress
`);
  return r.desktop;
}

function inspectDesktopWindows(pid: number): DesktopSnapshot {
  const raw = runPsJson<Omit<DesktopSnapshot, 'windows'> & { windows?: WinInfo | WinInfo[] }>(`
param([int]$TargetPid)
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public sealed class WinProbeItem {
  public long hwnd;
  public string cls;
  public string title;
  public bool visible;
}
public static class WinProbe {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint dwThreadId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowW(string lpClassName, string lpWindowName);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder sb, int max);
  public static string DesktopName() {
    uint need = 0;
    var sb = new StringBuilder(256);
    if (!GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()), 2, sb, (uint)(sb.Capacity * 2), out need)) return "";
    return sb.ToString();
  }
  public static List<WinProbeItem> ListForPid(uint targetPid) {
    var list = new List<WinProbeItem>();
    EnumWindows((h, l) => {
      uint p;
      GetWindowThreadProcessId(h, out p);
      if (p == targetPid) {
        var csb = new StringBuilder(256);
        var tsb = new StringBuilder(512);
        GetClassNameW(h, csb, csb.Capacity);
        GetWindowTextW(h, tsb, tsb.Capacity);
        list.Add(new WinProbeItem { hwnd = h.ToInt64(), cls = csb.ToString(), title = tsb.ToString(), visible = IsWindowVisible(h) });
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@
$createdTicks = ""
try { $p = Get-Process -Id $TargetPid -ErrorAction Stop; $createdTicks = $p.StartTime.ToFileTimeUtc().ToString() } catch {}
$wins = [WinProbe]::ListForPid([uint32]$TargetPid)
$winArr = @()
foreach ($w in $wins) { $winArr += $w }
[PSCustomObject]@{
  desktop = [WinProbe]::DesktopName()
  taskbarPresent = ([WinProbe]::FindWindowW("Shell_TrayWnd", $null) -ne [IntPtr]::Zero)
  createdTicks = $createdTicks
  windows = $winArr
} | ConvertTo-Json -Depth 4 -Compress
`, [String(pid)]);
  const normWins = Array.isArray(raw.windows) ? raw.windows : (raw.windows ? [raw.windows] : []);
  return { ...raw, windows: normWins };
}

function setWindowVisibility(hwnd: number, show: boolean): boolean {
  const r = runPsJson<{ ok: boolean }>(`
param([long]$Hwnd, [int]$Cmd)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinShowHelper {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
}
"@
[void][WinShowHelper]::ShowWindow([IntPtr]$Hwnd, $Cmd)
[PSCustomObject]@{ ok = [WinShowHelper]::IsWindowVisible([IntPtr]$Hwnd) } | ConvertTo-Json -Compress
`, [String(hwnd), show ? '5' : '0']);
  return r.ok;
}

function getProcessCreatedTicks(pid: number): string {
  const r = runPsJson<{ ticks: string }>(`
param([int]$TargetPid)
$ticks = ""
try { $p = Get-Process -Id $TargetPid -ErrorAction Stop; $ticks = $p.StartTime.ToFileTimeUtc().ToString() } catch {}
[PSCustomObject]@{ ticks = $ticks } | ConvertTo-Json -Compress
`, [String(pid)]);
  return r.ticks;
}

function sendQueryEndSession(hwnd: number): boolean {
  const r = runPsJson<{ sent: boolean }>(`
param([long]$Hwnd)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinQuitHelper {
  [DllImport("user32.dll", SetLastError = true)]
  public static extern IntPtr SendMessageTimeoutW(IntPtr hWnd, uint msg, UIntPtr wParam, IntPtr lParam, uint flags, uint timeoutMs, out UIntPtr result);
}
"@
[UIntPtr]$res = [UIntPtr]::Zero
$ok = [WinQuitHelper]::SendMessageTimeoutW([IntPtr]$Hwnd, 0x0011, [UIntPtr]::Zero, [IntPtr]1, 0x0002, 5000, [ref]$res) -ne [IntPtr]::Zero
[PSCustomObject]@{ sent = $ok } | ConvertTo-Json -Compress
`, [String(hwnd)]);
  return r.sent;
}

async function isPortOpen(port: number, timeoutMs = 500): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (open: boolean) => { clearTimeout(timer); sock.destroy(); resolve(open); };
    const timer = setTimeout(() => done(false), timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function killVerifiedProcessTree(proc: TrackedProcess): void {
  if (process.platform !== 'win32') {
    try { process.kill(proc.pid, 'SIGKILL'); } catch { /* gone */ }
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-kill-'));
  const file = path.join(dir, 'check.ps1');
  try {
    fs.writeFileSync(file, `param([int]$TargetPid, [string]$ExpectedTicks)
try {
  $p = Get-Process -Id $TargetPid -ErrorAction Stop
  $ticks = $p.StartTime.ToFileTimeUtc().ToString()
  if ($ExpectedTicks -and $ticks -ne $ExpectedTicks) { exit 2 }
  exit 0
} catch { exit 1 }
`, 'utf8');
    const check = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, '-TargetPid', String(proc.pid), '-ExpectedTicks', proc.createdTicks ?? ''],
      { windowsHide: true, timeout: 5_000 },
    );
    if (check.status === 0) {
      spawnSync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 });
    }
  } catch { /* best-effort cleanup */ } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function isolatedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(AOS_|AGENTIC_OS_|LATTICE_NATIVE_|LATTICE_INSTALL_CHANNEL|ELECTRON_RUN_AS_NODE)/i.test(k)) {
      delete env[k];
    }
  }
  return { ...env, ...extra };
}

function seedIsolatedData(root: string): { dataDir: string; profileDir: string; vaultDir: string } {
  const dataDir = path.join(root, 'data');
  const profileDir = path.join(root, 'profile');
  const vaultDir = path.join(root, 'vault');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ vaultPath: vaultDir }, null, 2));
  return { dataDir, profileDir, vaultDir };
}

async function waitForHealth(port: number, timeoutMs = 25_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(500) });
      if (res.status === 200) return true;
    } catch { /* keep polling */ }
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

afterEach(async () => {
  for (const proc of trackedProcs.splice(0).reverse()) {
    killVerifiedProcessTree(proc);
  }
  await new Promise((r) => setTimeout(r, 400));
  for (const dir of tempDirs.splice(0).reverse()) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  vi.restoreAllMocks();
});

describe('Section 8 Items 1–3: startup visibility, second-instance restore, and fail-fast exit', () => {
  it('Item 1a: scripts/open-app.ps1 refuses to launch on a non-Default hidden desktop unless -AllowHiddenDesktop is passed', () => {
    if (process.platform !== 'win32') return;
    const scriptText = fs.readFileSync(openAppScript, 'utf8');
    expect(scriptText).toContain('AllowHiddenDesktop');
    expect(scriptText).toContain('GetThreadDesktop');

    const desktop = currentDesktopName();
    if (desktop.toLowerCase() === 'default') return;

    const root = mkTemp('aos-open-desktop-');
    const marker = path.join(root, 'ran.txt');
    const noopExe = path.join(root, 'noop.exe');
    const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
    const csFile = path.join(root, 'noop.cs');
    fs.writeFileSync(
      csFile,
      `using System.IO; class Program { static void Main() { File.WriteAllText(${JSON.stringify(marker)}, "ran"); } }\n`,
    );
    execFileSync(csc, ['/nologo', '/target:winexe', `/out:${noopExe}`, csFile], { windowsHide: true });

    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', openAppScript, '-Executable', noopExe],
      { encoding: 'utf8', timeout: 15_000, windowsHide: true },
    );
    expect(res.status, `stdout=${res.stdout}\nstderr=${res.stderr}`).toBe(3);
    expect(`${res.stdout}\n${res.stderr}`).toMatch(/Default/i);
    expect(fs.existsSync(marker)).toBe(false);
  }, 30_000);

  it('Item 1b: by the time /api/health first answers, the Electron app already has a visible window and tray host', async () => {
    if (process.platform !== 'win32') return;
    expect(fs.existsSync(electronExe), 'electron.exe must be present').toBe(true);
    expect(fs.existsSync(desktopMainJs), 'app-dist/desktop/main.js must be compiled').toBe(true);

    const root = mkTemp('aos-vis-item1-');
    const { dataDir, profileDir } = seedIsolatedData(root);
    const port = await findFreePort();

    const child = spawn(
      electronExe,
      [desktopMainJs, '--channel', 'v2', '--repo', goodRepoDir, '--data', dataDir, '--port', String(port), '--profile', profileDir],
      { env: isolatedEnv(), stdio: 'pipe', windowsHide: false },
    );
    const tracked: TrackedProcess = { pid: child.pid!, child };
    trackedProcs.push(tracked);

    const healthy = await waitForHealth(port, 30_000);
    expect(healthy, 'service /api/health must answer').toBe(true);

    // Immediately on first /api/health 200 OK, inspect top-level windows for this exact Electron PID.
    const snap = inspectDesktopWindows(child.pid!);
    const mainWin = snap.windows.find((w) => w.visible && w.title === 'Lattice Aspect' && w.cls === 'Chrome_WidgetWin_1');
    const trayWin = snap.windows.find((w) => w.cls === 'Electron_NotifyIconHostWindow');

    expect(mainWin, `expected visible Chrome_WidgetWin_1 titled 'Lattice Aspect' immediately at /api/health; got windows=${JSON.stringify(snap.windows)}`).toBeDefined();
    expect(trayWin, `expected Electron_NotifyIconHostWindow immediately at /api/health; got windows=${JSON.stringify(snap.windows)}`).toBeDefined();
  }, 45_000);

  it('Item 2: startup visibility controller queues pre-window show, recreates destroyed window, and a second Electron launch restores a hidden window', async () => {
    const modPath = path.join(here, 'startup-visibility.ts');
    expect(fs.existsSync(modPath), 'desktop/startup-visibility.ts must exist').toBe(true);
    const mod = await import('./startup-visibility.js');

    // 2a. Unit: requestShow before window exists sets pendingShow; flushPendingShow reveals it; destroyed window triggers recreateWindow.
    let winAlive = false;
    const shown: string[] = [];
    const recreated: number[] = [];
    const ctrl = mod.createStartupVisibilityController({
      hasLiveWindow: () => winAlive,
      showExistingWindow: () => { shown.push('show'); },
      recreateWindow: () => { recreated.push(1); winAlive = true; shown.push('recreated'); },
      showError: () => undefined,
      stopService: async () => undefined,
      completeQuit: () => undefined,
    });
    ctrl.requestShow();
    expect(ctrl.hasPendingShow()).toBe(true);
    expect(shown).toEqual([]);
    winAlive = true;
    ctrl.flushPendingShow();
    expect(ctrl.hasPendingShow()).toBe(false);
    expect(shown).toEqual(['show']);

    // Window unexpectedly destroyed after startup: second-instance / tray Open recreates it.
    ctrl.markStarted();
    winAlive = false;
    ctrl.requestShow();
    expect(recreated).toEqual([1]);
    expect(shown).toEqual(['show', 'recreated']);

    // 2b. Live Electron: hide visible main window (simulating hidden-in-tray), launch a second instance -> window becomes visible again.
    if (process.platform !== 'win32') return;
    const root = mkTemp('aos-vis-item2-');
    const { dataDir, profileDir } = seedIsolatedData(root);
    const port = await findFreePort();

    const first = spawn(
      electronExe,
      [desktopMainJs, '--channel', 'v2', '--repo', goodRepoDir, '--data', dataDir, '--port', String(port), '--profile', profileDir],
      { env: isolatedEnv(), stdio: 'pipe', windowsHide: false },
    );
    trackedProcs.push({ pid: first.pid!, child: first });
    expect(await waitForHealth(port, 30_000)).toBe(true);

    // Wait briefly until window is present (up to 5 s) so hiding tests Item 2 independently of Item 1.
    let mainWin: WinInfo | undefined;
    const waitWinDeadline = Date.now() + 8_000;
    while (Date.now() < waitWinDeadline) {
      const snap = inspectDesktopWindows(first.pid!);
      mainWin = snap.windows.find((w) => w.visible && w.title === 'Lattice Aspect' && w.cls === 'Chrome_WidgetWin_1');
      if (mainWin) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(mainWin, 'first instance must have a visible main window').toBeDefined();

    // Hide the window to simulate closed-to-tray state.
    expect(setWindowVisibility(mainWin!.hwnd, false)).toBe(false);

    // Second launch with the same profile must hand off and bring the window back visible.
    const second = spawnSync(
      electronExe,
      [desktopMainJs, '--channel', 'v2', '--profile', profileDir],
      { env: isolatedEnv(), timeout: 15_000, windowsHide: false },
    );
    expect(second.status).toBe(0);

    let restored = false;
    const restoreDeadline = Date.now() + 8_000;
    while (Date.now() < restoreDeadline) {
      const snap = inspectDesktopWindows(first.pid!);
      const cur = snap.windows.find((w) => w.hwnd === mainWin!.hwnd);
      if (cur?.visible) { restored = true; break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(restored, 'second launch must make the hidden main window visible again').toBe(true);
  }, 60_000);

  it('Item 3: startup failure shows an error and exits non-zero (never stays running unseen, even if service stop fails)', async () => {
    const modPath = path.join(here, 'startup-visibility.ts');
    expect(fs.existsSync(modPath), 'desktop/startup-visibility.ts must exist').toBe(true);
    const mod = await import('./startup-visibility.js');

    // 3a. Unit (H1): failStartup tears down UI and stops service BEFORE blocking on showError,
    // and guarantees completeQuit(1) even when stopService or showError throws.
    const events: string[] = [];
    const ctrl = mod.createStartupVisibilityController({
      hasLiveWindow: () => false,
      showExistingWindow: () => events.push('show'),
      recreateWindow: () => events.push('recreate'),
      destroyUi: () => events.push('destroyUi'),
      showError: (title, detail) => events.push(`error:${title}:${detail}`),
      stopService: async () => { events.push('stop'); throw new Error('stop boom'); },
      completeQuit: (code) => events.push(`quit:${code}`),
    });
    await ctrl.failStartup(new Error('window creation failed'));
    expect(ctrl.isStartupFailed()).toBe(true);
    expect(events[0]).toBe('destroyUi');
    expect(events[1]).toBe('stop');
    expect(events[2]).toContain('error:Lattice Aspect could not start:window creation failed');
    expect(events[3]).toBe('quit:1');
    // Idempotent: second failStartup is a no-op.
    await ctrl.failStartup(new Error('duplicate'));
    expect(events.filter((e) => e.startsWith('quit:'))).toHaveLength(1);

    // Throwing showError must STILL call completeQuit(1).
    const errEvents: string[] = [];
    const throwingCtrl = mod.createStartupVisibilityController({
      hasLiveWindow: () => false,
      showExistingWindow: () => undefined,
      recreateWindow: () => undefined,
      destroyUi: () => errEvents.push('destroyUi'),
      showError: () => { errEvents.push('showError-throw'); throw new Error('modal failed'); },
      stopService: async () => { errEvents.push('stop'); },
      completeQuit: (code) => errEvents.push(`quit:${code}`),
    });
    await throwingCtrl.failStartup(new Error('boom'));
    expect(errEvents).toEqual(['destroyUi', 'stop', 'showError-throw', 'quit:1']);

    // 3b. Live Electron: throwaway repo whose service answers /api/page/proof, breaks GET / (loadURL fails),
    // and throws from owned.stop(). Must show 'Lattice Aspect could not start', NEVER 'Some programs haven’t stopped', and exit non-zero.
    if (process.platform !== 'win32') return;
    const root = mkTemp('aos-vis-item3-');
    const badRepo = path.join(root, 'bad-repo');
    const { dataDir, profileDir } = seedIsolatedData(root);
    const port = await findFreePort();

    const startedMarker = path.join(root, 'bad-started.txt');
    const stoppedMarker = path.join(root, 'bad-stopped.txt');
    fs.mkdirSync(path.join(badRepo, 'dist', 'client'), { recursive: true });
    fs.mkdirSync(path.join(badRepo, 'dist', 'server', 'server'), { recursive: true });
    fs.writeFileSync(path.join(badRepo, 'package.json'), JSON.stringify({ name: 'agentic-os', type: 'module' }) + '\n');
    fs.writeFileSync(path.join(badRepo, 'dist', 'client', 'index.html'), '<html></html>\n');
    fs.writeFileSync(
      path.join(badRepo, 'dist', 'server', 'server', 'config.js'),
      `export function loadConfig(opts) { return { repoRoot: opts.repoRoot, dataDir: opts.dataDir, port: opts.port }; }\n`,
    );
    fs.writeFileSync(
      path.join(badRepo, 'dist', 'server', 'server', 'start.js'),
      `import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
export async function startServer({ config }) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const keyFile = path.join(config.dataDir, 'page.key');
  const key = fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8').trim() : crypto.randomBytes(32).toString('base64url');
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, key + '\\n');
  const boot = crypto.randomUUID();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1:' + config.port);
    if (u.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (u.pathname === '/api/page/proof') {
      const n = u.searchParams.get('n') || '';
      const proof = crypto.createHmac('sha256', key).update(boot + ':' + n).digest('base64url');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ boot, proof }));
      return;
    }
    // Force BrowserWindow.loadURL(origin) to reject immediately.
    req.socket.destroy();
  });
  await new Promise((resolve) => server.listen(config.port, '127.0.0.1', resolve));
  fs.writeFileSync(${JSON.stringify(startedMarker)}, 'started');
  return {
    url: 'http://127.0.0.1:' + config.port,
    stop: async () => {
      fs.writeFileSync(${JSON.stringify(stoppedMarker)}, 'stopped');
      await new Promise((r) => server.close(() => r()));
      throw new Error('simulated stop failure during startup abort');
    },
  };
}
`,
    );

    const dialogLog = path.join(root, 'dialogs.txt');
    const preDismissLog = path.join(root, 'pre-dismiss.json');
    const child = spawn(
      electronExe,
      [desktopMainJs, '--channel', 'v2', '--repo', badRepo, '--data', dataDir, '--port', String(port), '--profile', profileDir],
      { env: isolatedEnv(), stdio: 'pipe', windowsHide: false },
    );
    trackedProcs.push({ pid: child.pid!, child });

    const watcherScript = path.join(root, 'watch-dialogs.ps1');
    fs.writeFileSync(watcherScript, `param([int]$TargetPid, [string]$LogFile, [int]$Port, [string]$StoppedMarker, [string]$PreDismissLog)
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class DlgWatcher {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  public static long FindDialog(uint targetPid, out string title) {
    long found = 0;
    string t = "";
    EnumWindows((h, l) => {
      uint p;
      GetWindowThreadProcessId(h, out p);
      if (p == targetPid && IsWindowVisible(h)) {
        var csb = new StringBuilder(128);
        GetClassNameW(h, csb, csb.Capacity);
        if (csb.ToString() == "#32770") {
          var tsb = new StringBuilder(512);
          GetWindowTextW(h, tsb, tsb.Capacity);
          found = h.ToInt64();
          t = tsb.ToString();
          return false;
        }
      }
      return true;
    }, IntPtr.Zero);
    title = t;
    return found;
  }
  public static bool HasVisibleMainWindow(uint targetPid) {
    bool found = false;
    EnumWindows((h, l) => {
      uint p;
      GetWindowThreadProcessId(h, out p);
      if (p == targetPid && IsWindowVisible(h)) {
        var csb = new StringBuilder(128);
        GetClassNameW(h, csb, csb.Capacity);
        if (csb.ToString() == "Chrome_WidgetWin_1") {
          found = true;
          return false;
        }
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static void Dismiss(long hwnd) {
    var h = new IntPtr(hwnd);
    PostMessageW(h, 0x0111, new IntPtr(1), IntPtr.Zero);
    PostMessageW(h, 0x0010, IntPtr.Zero, IntPtr.Zero);
  }
}
"@
$seenHandles = New-Object System.Collections.Generic.HashSet[long]
$end = (Get-Date).AddSeconds(20)
while ((Get-Date) -lt $end) {
  $title = ""
  $h = [DlgWatcher]::FindDialog([uint32]$TargetPid, [ref]$title)
  if ($h -ne 0) {
    if ($seenHandles.Add($h)) {
      if (-not (Test-Path -LiteralPath $PreDismissLog)) {
        $portOpen = $false
        $tcp = New-Object System.Net.Sockets.TcpClient
        try { $ar = $tcp.BeginConnect('127.0.0.1', $Port, $null, $null); $portOpen = $ar.AsyncWaitHandle.WaitOne(300) -and $tcp.Connected } catch { $portOpen = $false } finally { $tcp.Close() }
        [PSCustomObject]@{
          stoppedBeforeModal = (Test-Path -LiteralPath $StoppedMarker)
          portOpenBeforeModal = $portOpen
          appSurfaceBeforeModal = [DlgWatcher]::HasVisibleMainWindow([uint32]$TargetPid)
        } | ConvertTo-Json -Compress | Set-Content -Path $PreDismissLog
      }
      $texts = New-Object System.Collections.Generic.List[string]
      if ($title) { $texts.Add($title) }
      try {
        $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$h)
        $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)
        foreach ($el in $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)) {
          $n = $el.Current.Name
          if ($n) { $texts.Add($n) }
        }
      } catch { }
      Add-Content -Path $LogFile -Value (($texts -join ' | ') -replace '[\\r\\n]+', ' ')
    }
    [DlgWatcher]::Dismiss($h)
  }
  if (-not (Get-Process -Id $TargetPid -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Milliseconds 100
}
`, 'utf8');
    const watcher = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', watcherScript, '-TargetPid', String(child.pid!), '-LogFile', dialogLog, '-Port', String(port), '-StoppedMarker', stoppedMarker, '-PreDismissLog', preDismissLog],
      { windowsHide: true, stdio: 'ignore' },
    );
    trackedProcs.push({ pid: watcher.pid!, child: watcher });

    const exitCode = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), 18_000);
      child.once('exit', (code) => { clearTimeout(timer); resolve(code ?? -1); });
    });

    const seenDialogs = fs.existsSync(dialogLog) ? fs.readFileSync(dialogLog, 'utf8').trim().split(/\r?\n/).filter(Boolean) : [];
    expect(fs.existsSync(startedMarker), 'stand-in startServer must have been reached').toBe(true);
    expect(fs.existsSync(stoppedMarker), 'failStartup must have called owned.stop()').toBe(true);
    expect(fs.existsSync(preDismissLog), 'watcher must have captured state before dismissing modal').toBe(true);
    const preDismiss = JSON.parse(fs.readFileSync(preDismissLog, 'utf8')) as {
      stoppedBeforeModal: boolean;
      portOpenBeforeModal: boolean;
      appSurfaceBeforeModal: boolean;
    };
    expect(preDismiss.stoppedBeforeModal, 'H1: service must be stopped BEFORE modal blocks').toBe(true);
    expect(preDismiss.portOpenBeforeModal, 'H1: /api/health port must already be closed BEFORE modal blocks').toBe(false);
    expect(preDismiss.appSurfaceBeforeModal, 'H1: blank window and tray must be destroyed BEFORE modal blocks').toBe(false);
    expect(seenDialogs.some((d) => /could not start/i.test(d)), `expected startup error dialog; seen=${JSON.stringify(seenDialogs)}`).toBe(true);
    expect(seenDialogs.some((d) => /haven’t stopped|unresolved/i.test(d)), `must never enter headless recovery dialog; seen=${JSON.stringify(seenDialogs)}`).toBe(false);
    expect(exitCode, 'failed startup must exit non-zero instead of staying running unseen').not.toBeNull();
    expect(exitCode).not.toBe(0);
  }, 45_000);

  it('S9-4: Quit while startServer() is still starting stops spawned children, closes the port, releases the data lock, and lets the next start come up cleanly', async () => {
    if (process.platform !== 'win32') return;
    expect(fs.existsSync(electronExe), 'electron.exe must be present').toBe(true);
    expect(fs.existsSync(desktopMainJs), 'app-dist/desktop/main.js must be compiled').toBe(true);

    const root = mkTemp('aos-vis-s9-4-');
    const slowRepo = path.join(root, 'slow-repo');
    const { dataDir, profileDir } = seedIsolatedData(root);
    const port = await findFreePort();
    const lockFile = path.join(dataDir, '.standin.lock');
    const midstartFile = path.join(dataDir, 'midstart-ready.json');
    const stopCalledFile = path.join(dataDir, 'stop-called.txt');

    fs.mkdirSync(path.join(slowRepo, 'dist', 'client'), { recursive: true });
    fs.mkdirSync(path.join(slowRepo, 'dist', 'server', 'server'), { recursive: true });
    fs.writeFileSync(path.join(slowRepo, 'package.json'), JSON.stringify({ name: 'agentic-os', type: 'module' }) + '\n');
    fs.writeFileSync(path.join(slowRepo, 'dist', 'client', 'index.html'), '<html><title>Lattice Aspect</title><body>ok</body></html>\n');
    fs.writeFileSync(
      path.join(slowRepo, 'dist', 'server', 'server', 'config.js'),
      `export function loadConfig(opts) { return { repoRoot: opts.repoRoot, dataDir: opts.dataDir, port: opts.port }; }\n`,
    );
    fs.writeFileSync(
      path.join(slowRepo, 'dist', 'server', 'server', 'start.js'),
      `import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
export async function startServer({ config }) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const lockPath = ${JSON.stringify(lockFile)};
  let fd;
  try { fd = fs.openSync(lockPath, 'wx'); }
  catch { throw new Error('Data folder lock already held: ' + lockPath); }
  fs.writeFileSync(fd, String(process.pid));
  fs.closeSync(fd);
  const keyFile = path.join(config.dataDir, 'page.key');
  const key = fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8').trim() : crypto.randomBytes(32).toString('base64url');
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, key + '\\n');
  const boot = crypto.randomUUID();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1:' + config.port);
    if (u.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (u.pathname === '/api/page/proof') {
      const n = u.searchParams.get('n') || '';
      const proof = crypto.createHmac('sha256', key).update(boot + ':' + n).digest('base64url');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ boot, proof }));
      return;
    }
    if (u.pathname.startsWith('/api/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Lattice Aspect</title></head><body>ok</body></html>');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.port, '127.0.0.1', resolve); });
  const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore', windowsHide: true });
  helper.unref();
  const delayMs = Number(process.env.AOS_SLOW_START_MS || '0');
  if (delayMs > 0) {
    fs.writeFileSync(${JSON.stringify(midstartFile)}, JSON.stringify({ electronPid: process.pid, childPid: helper.pid, lockPath, port: config.port }));
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  let stopped = false;
  return {
    url: 'http://127.0.0.1:' + config.port,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      fs.writeFileSync(${JSON.stringify(stopCalledFile)}, 'stopped');
      try { if (helper.pid) process.kill(helper.pid, 'SIGKILL'); } catch { /* gone */ }
      await new Promise((r) => server.close(() => r()));
      try { fs.unlinkSync(lockPath); } catch { /* gone */ }
    },
  };
}
`,
    );

    // Boot #1: startServer() acquires lock, binds port, spawns helper child, and delays 2.5 s before resolving.
    const first = spawn(
      electronExe,
      [desktopMainJs, '--channel', 'v2', '--repo', slowRepo, '--data', dataDir, '--port', String(port), '--profile', profileDir],
      { env: isolatedEnv({ AOS_SLOW_START_MS: '2500' }), stdio: 'pipe', windowsHide: false },
    );
    const firstExit = new Promise<number | null>((resolve) => first.once('exit', (code) => resolve(code ?? -1)));
    const firstTracked: TrackedProcess = { pid: first.pid!, child: first };
    trackedProcs.push(firstTracked);

    // Wait until startServer() is mid-flight (lock acquired, port bound, child spawned, still delaying 2.5 s).
    const midDeadline = Date.now() + 20_000;
    while (!fs.existsSync(midstartFile) && Date.now() < midDeadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(fs.existsSync(midstartFile), 'stand-in startServer must reach mid-start state').toBe(true);
    const mid = JSON.parse(fs.readFileSync(midstartFile, 'utf8')) as { electronPid: number; childPid: number; lockPath: string; port: number };
    const electronTicks = getProcessCreatedTicks(mid.electronPid);
    const childTicks = getProcessCreatedTicks(mid.childPid);
    expect(electronTicks.length).toBeGreaterThan(0);
    expect(childTicks.length).toBeGreaterThan(0);
    trackedProcs.push({ pid: mid.childPid, createdTicks: childTicks });

    // Confirm both main window and tray host exist mid-start, then trigger Quit before startServer() resolves.
    const snap = inspectDesktopWindows(first.pid!);
    const mainWin = snap.windows.find((w) => w.visible && w.title === 'Lattice Aspect' && w.cls === 'Chrome_WidgetWin_1');
    const trayWin = snap.windows.find((w) => w.cls === 'Electron_NotifyIconHostWindow');
    expect(mainWin, `expected main window mid-start; windows=${JSON.stringify(snap.windows)}`).toBeDefined();
    expect(trayWin, `expected tray host mid-start; windows=${JSON.stringify(snap.windows)}`).toBeDefined();

    expect(sendQueryEndSession(mainWin!.hwnd), 'Quit message must be delivered to main window mid-start').toBe(true);

    const exitCode = await Promise.race([
      firstExit,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000)),
    ]);

    // Give OS a tiny moment to settle exited process handles before measuring.
    await new Promise((r) => setTimeout(r, 250));
    const electronStillAlive = getProcessCreatedTicks(mid.electronPid) === electronTicks;
    const childStillAlive = getProcessCreatedTicks(mid.childPid) === childTicks;
    const portOpenAfterQuit = await isPortOpen(port);
    const lockStillHeld = fs.existsSync(lockFile);
    const stopCalled = fs.existsSync(stopCalledFile);

    // Boot #2: verify whether the next start immediately comes up cleanly on the exact same dataDir and port.
    const second = spawn(
      electronExe,
      [desktopMainJs, '--channel', 'v2', '--repo', slowRepo, '--data', dataDir, '--port', String(port), '--profile', profileDir],
      { env: isolatedEnv({ AOS_SLOW_START_MS: '0' }), stdio: 'pipe', windowsHide: false },
    );
    trackedProcs.push({ pid: second.pid!, child: second });
    const nextStartHealthy = await waitForHealth(port, 12_000);

    console.log('[S9-4 measurement]', JSON.stringify({
      exitCode,
      electronPid: mid.electronPid,
      electronCreatedTicks: electronTicks,
      electronStillAlive,
      childPid: mid.childPid,
      childCreatedTicks: childTicks,
      childStillAlive,
      port,
      portOpenAfterQuit,
      lockStillHeld,
      stopCalled,
      nextStartHealthy,
    }));

    expect(exitCode, 'first Electron instance must exit after mid-start Quit').toBe(0);
    expect(electronStillAlive, 'Electron process must be gone after mid-start Quit').toBe(false);
    expect(childStillAlive, 'child process spawned during startServer() must be ended on mid-start Quit').toBe(false);
    expect(portOpenAfterQuit, 'loopback port must be closed after mid-start Quit').toBe(false);
    expect(lockStillHeld, 'data folder lock must be released on mid-start Quit').toBe(false);
    expect(stopCalled, 'service.stop() must have run on mid-start Quit').toBe(true);
    expect(nextStartHealthy, 'next start must immediately come up cleanly').toBe(true);
  }, 60_000);
});
