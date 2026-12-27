import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { calls, distLabel, endStages, freePort, health, makeStage, nextBuild, openApp, RELEASE, repoRoot, restartArgs, runRelease, snapshots } from './release-standin.js';
// @ts-expect-error plain JavaScript helper script
import { detectCheckoutInfo } from '../../scripts/install-channel.mjs';
// @ts-expect-error plain JavaScript helper script
import * as releaseRestart from '../../scripts/release-restart.mjs';

const tempDirs: string[] = [];
const cleanPids: number[] = [];

function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const pid of cleanPids.splice(0)) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  await endStages();
});

describe('Section 8 Item 4: release.mjs install --restart UI visibility verification', () => {
  it('reports failure when the reopened app answers /api/health with the right build but has neither a visible window nor a tray icon', async () => {
    const stage = await makeStage('good');
    nextBuild(stage, 'good', 'v2');

    // A headless Node stand-in answers /api/health + build identity but creates NO window and NO tray icon.
    const run = runRelease(stage, [...restartArgs(stage), '--require-ui', '--ui-wait', '2', '--allow-hidden-desktop']);
    const code = await run.done;
    const out = run.out();

    expect(code, `install --restart MUST fail when reopened app has no window and no tray icon; stdout:\n${out}`).not.toBe(0);
    expect(out).not.toContain('Installed and restarted.');
    expect(out).toMatch(/window|tray/i);

    const [snap] = snapshots(stage);
    expect(snap).toBeTruthy();
    const record = JSON.parse(fs.readFileSync(path.join(snap!, 'restart.json'), 'utf8')) as {
      outcome: string;
      steps: Array<{ step: string; ui?: { ok: boolean } }>;
    };
    expect(record.outcome).not.toBe('installed');
    expect(record.steps.some((s) => s.step === 'health' && s.ui?.ok === false)).toBe(true);
  }, 60_000);

  it('records UI evidence on the health step and prints window/tray handle in the summary when UI check passes', async () => {
    const stage = await makeStage('good');
    nextBuild(stage, 'good', 'v2');
    const dir = mkTemp('aos-ui-standin-');
    const uiCheck = path.join(dir, 'ui-pass.mjs');
    fs.writeFileSync(
      uiCheck,
      `console.log(JSON.stringify({
  ok: true,
  pid: 4242,
  desktop: 'Default',
  taskbarPresent: true,
  hasVisibleWindow: true,
  windowHandle: '0x1A2B3C',
  windowTitle: 'Lattice Aspect v2',
  windowClass: 'Chrome_WidgetWin_1',
  hasTrayIcon: true,
  trayHandle: '0x4D5E6F',
  reason: 'ok',
}));
process.exit(0);
`,
    );

    const run = runRelease(stage, [...restartArgs(stage), '--require-ui', '--ui-check', uiCheck, '--ui-wait', '3']);
    const code = await run.done;
    const out = run.out();
    // Gateway is not running in this minimal stage, so exit 3 is healthy app + absent gateway.
    expect(code, `stdout:\n${out}`).toBe(3);
    expect(out).toContain('Installed and restarted.');
    expect(out).toContain('0x1A2B3C');

    const [snap] = snapshots(stage);
    const record = JSON.parse(fs.readFileSync(path.join(snap!, 'restart.json'), 'utf8')) as {
      outcome: string;
      steps: Array<{ step: string; ui?: { ok: boolean; windowHandle?: string; trayHandle?: string } }>;
    };
    expect(record.outcome).toBe('installed');
    // Must preserve the 4-step schema ['open', 'health'] (or ['close', 'build', 'open', 'health']) without adding a 5th step name.
    expect(record.steps.map((s) => s.step)).toEqual(['build', 'open', 'health']);
    expect(record.steps.find((s) => s.step === 'health')?.ui).toMatchObject({
      ok: true,
      windowHandle: '0x1A2B3C',
      trayHandle: '0x4D5E6F',
    });
  }, 60_000);

  it('scripts/check-app-ui.ps1 returns exit 1 and ok:false for a headless Node process with no window or tray icon', () => {
    if (process.platform !== 'win32') return;
    const checkScript = path.join(repoRoot, 'scripts', 'check-app-ui.ps1');
    expect(fs.existsSync(checkScript), 'scripts/check-app-ui.ps1 must exist').toBe(true);

    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
    cleanPids.push(child.pid!);

    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', checkScript, '-ProcessId', String(child.pid!), '-AllowHiddenDesktop'],
      { encoding: 'utf8', timeout: 15_000, windowsHide: true },
    );
    expect(res.status).toBe(1);
    const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
    const parsed = JSON.parse(lines[lines.length - 1]!) as {
      ok: boolean;
      hasVisibleWindow: boolean;
      hasTrayIcon: boolean;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.hasVisibleWindow).toBe(false);
    expect(parsed.hasTrayIcon).toBe(false);
  }, 20_000);

  it('H2: rollback of a UI-rejected windowless listening app invokes --leftover --allowListening and restores v1 in dist/', async () => {
    const stage = await makeStage('good');
    nextBuild(stage, 'good', 'v2');
    const dir = mkTemp('aos-ui-h2-');
    const logFile = path.join(dir, 'closer-calls.json');

    // UI checker fails while dist/app.mjs is v2 (windowless rejected build), and passes once rolled back to v1.
    const uiCheck = path.join(dir, 'ui-flaky.mjs');
    fs.writeFileSync(
      uiCheck,
      `import fs from 'node:fs';
import path from 'node:path';
const appFile = path.join(${JSON.stringify(stage.repo)}, 'dist', 'app.mjs');
const src = fs.existsSync(appFile) ? fs.readFileSync(appFile, 'utf8') : '';
if (src.includes("LABEL = 'v2'")) {
  console.log(JSON.stringify({ ok: false, pid: 0, desktop: 'Default', taskbarPresent: true, hasVisibleWindow: false, windowHandle: '', windowTitle: '', windowClass: '', hasTrayIcon: false, trayHandle: '', reason: 'simulated windowless v2' }));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, pid: 5555, desktop: 'Default', taskbarPresent: true, hasVisibleWindow: true, windowHandle: '0xBEEF', windowTitle: 'Lattice Aspect', windowClass: 'Chrome_WidgetWin_1', hasTrayIcon: true, trayHandle: '0xCAFE', reason: 'ok' }));
process.exit(0);
`,
    );

    // Custom closer simulates real quit-app.ps1 behavior for a windowless app:
    // graceful --force returns { result: 'not-running' } (0 titled windows!) leaving the stand-in listening,
    // while --leftover --allowListening forwards to the stage's real closer to end the rejected process!
    const customCloser = path.join(dir, 'windowless-closer.mjs');
    fs.writeFileSync(
      customCloser,
      `import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const logFile = ${JSON.stringify(logFile)};
const realCloser = ${JSON.stringify(stage.closer)};
const args = process.argv.slice(2);
const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
prev.push(args);
fs.writeFileSync(logFile, JSON.stringify(prev));
if (args.includes('--leftover')) {
  if (!args.includes('--allowListening')) {
    console.log(JSON.stringify({ result: 'refused', pids: [], message: 'missing --allowListening' }));
    process.exit(3);
  }
  // Delegate to stage.closer with --force (without --leftover) so it stops the listening stand-in by PID file.
  const forwarded = [...args.filter((a) => a !== '--leftover' && a !== '--allowListening'), '--force'];
  const r = spawnSync(process.execPath, [realCloser, ...forwarded], { encoding: 'utf8' });
  process.stdout.write(r.stdout || '');
  process.stderr.write(r.stderr || '');
  process.exit(r.status ?? 1);
}
console.log(JSON.stringify({ result: 'not-running', pids: [], message: 'No window titled Lattice Aspect belongs to the process.' }));
process.exit(0);
`,
    );

    const baseArgs = restartArgs(stage);
    const idx = baseArgs.indexOf('--close-with');
    baseArgs[idx + 1] = customCloser;
    const run = runRelease(stage, [...baseArgs, '--require-ui', '--ui-check', uiCheck, '--ui-wait', '1']);
    const code = await run.done;
    const out = run.out();

    expect(code, `H2: rejected windowless build must roll back cleanly (exit 4); stdout:\n${out}`).toBe(4);
    expect(distLabel(stage), 'H2: dist/ must be rolled back to v1').toBe('v1');
    const callsMade = JSON.parse(fs.readFileSync(logFile, 'utf8')) as string[][];
    expect(callsMade.some((c) => c.includes('--leftover') && c.includes('--allowListening')), `expected --leftover --allowListening; calls=${JSON.stringify(callsMade)}`).toBe(true);
  }, 60_000);
});

describe('Section 9 Items 1–2: refuse --allow-hidden-desktop on real installs and refuse non-Default desktop before closing', () => {
  it('S9-1: refuses --allow-hidden-desktop on a real (canonicalTarget) install with exit 2 and "Nothing was changed." before idle check or lease', async () => {
    const dir = mkTemp('aos-s9-hidden-refuse-');
    const dataDir = path.join(dir, 'data');
    const backupsDir = path.join(dir, 'backups');
    const installDir = path.join(dir, 'install');
    const leasesDir = path.join(dir, 'leases');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(backupsDir, { recursive: true });
    fs.mkdirSync(installDir, { recursive: true });
    fs.mkdirSync(leasesDir, { recursive: true });
    const port = await freePort();
    const checkout = detectCheckoutInfo(repoRoot) as { isGit: boolean; isWorktree: boolean; branch: string };
    const channel = checkout.isGit && !checkout.isWorktree && checkout.branch === 'main' ? 'v1' : 'v2';
    // Inside a detached non-worktree clone (such as check:isolated's C:\Temp\aos-checks\current), guardReleaseTarget
    // refuses v2 against a primary git checkout before reaching restartPlan(); copy scripts/ into a clean non-git temp
    // checkout so canonicalTarget === true (sameRepoAsHere && channel === 'v2') is exercised safely without touching v1/v2.
    let releaseScript = RELEASE;
    let releaseCwd = repoRoot;
    if (checkout.isGit && !checkout.isWorktree && checkout.branch !== 'main') {
      const isoRepo = path.join(dir, 'iso-repo');
      fs.cpSync(path.join(repoRoot, 'scripts'), path.join(isoRepo, 'scripts'), { recursive: true });
      releaseScript = path.join(isoRepo, 'scripts', 'release.mjs');
      releaseCwd = isoRepo;
    }

    // Omit --no-shell and --repo so canonicalTarget === true; pass nonexistent --close-with as a safety backstop so
    // nothing can ever proceed to idle/lease/build even in a red-phase run.
    const res = spawnSync(
      process.execPath,
      [
        releaseScript, 'install', '--channel', channel, '--restart', '--allow-hidden-desktop',
        '--data', dataDir, '--backups', backupsDir, '--install-dir', installDir,
        '--port', String(port), '--gateway-port', '0',
        '--app-exe', path.join(installDir, 'Lattice Aspect v2.exe'),
        '--close-with', path.join(dir, 'nonexistent-closer.mjs'),
      ],
      {
        cwd: releaseCwd,
        env: {
          ...process.env,
          AOS_LEASES_DIR: leasesDir,
          AOS_UPDATE_MARKER: path.join(dir, 'updating.json'),
          AOS_GATEWAY_BACKEND: path.join(dir, 'gateway-backend.json'),
          LOCALAPPDATA: path.join(dir, 'localappdata'),
          NODE_NO_WARNINGS: '1',
        },
        encoding: 'utf8',
        timeout: 15_000,
        windowsHide: true,
      },
    );
    const out = `${res.stdout}\n${res.stderr}`;
    expect(res.status, `expected exit 2 refusing --allow-hidden-desktop; output:\n${out}`).toBe(2);
    expect(out).toMatch(/allow-hidden-desktop/i);
    expect(out).toContain('Nothing was changed.');
    expect(fs.readdirSync(backupsDir)).toEqual([]);
  }, 20_000);

  it('S9-2a: checkCallerDesktop and callerDesktopVerdict evaluate desktop checks deterministically (never vacuous on WinSta0\\Default)', () => {
    expect(typeof releaseRestart.checkCallerDesktop, 'checkCallerDesktop must be exported').toBe('function');
    expect(typeof releaseRestart.callerDesktopVerdict, 'callerDesktopVerdict must be exported').toBe('function');

    const dir = mkTemp('aos-s9-desk-unit-');
    const hiddenHelper = path.join(dir, 'desk-hidden.mjs');
    const defaultHelper = path.join(dir, 'desk-default.mjs');
    fs.writeFileSync(
      hiddenHelper,
      `console.log(JSON.stringify({ ok: false, windowStation: 'WinSta0', desktop: 'exebox-test', reason: 'not default' })); process.exit(1);\n`,
    );
    fs.writeFileSync(
      defaultHelper,
      `console.log(JSON.stringify({ ok: true, windowStation: 'WinSta0', desktop: 'Default', reason: 'ok' })); process.exit(0);\n`,
    );

    const hiddenRes = releaseRestart.checkCallerDesktop({ helper: hiddenHelper }) as { ok: boolean; windowStation: string; desktop: string };
    expect(hiddenRes.ok).toBe(false);
    expect(hiddenRes.windowStation).toBe('WinSta0');
    expect(hiddenRes.desktop).toBe('exebox-test');
    const hiddenVerdict = releaseRestart.callerDesktopVerdict(hiddenRes) as { ok: boolean; refusal?: string };
    expect(hiddenVerdict.ok).toBe(false);
    expect(hiddenVerdict.refusal).toContain('WinSta0\\exebox-test');
    expect(hiddenVerdict.refusal).toContain('WinSta0\\Default');
    expect(hiddenVerdict.refusal).toContain('Nothing was changed.');

    const defaultRes = releaseRestart.checkCallerDesktop({ helper: defaultHelper }) as { ok: boolean; windowStation: string; desktop: string };
    expect(defaultRes.ok).toBe(true);
    const defaultVerdict = releaseRestart.callerDesktopVerdict(defaultRes) as { ok: boolean; refusal?: string };
    expect(defaultVerdict.ok).toBe(true);
    expect(defaultVerdict.refusal).toBeUndefined();

    if (process.platform === 'win32') {
      const realCheck = path.join(repoRoot, 'scripts', 'check-app-ui.ps1');
      const live = releaseRestart.checkCallerDesktop({ helper: realCheck }) as { ok: boolean; windowStation: string; desktop: string };
      expect(live.windowStation.length).toBeGreaterThan(0);
      expect(live.desktop.length).toBeGreaterThan(0);
      expect(live.ok).toBe(live.windowStation.toLowerCase() === 'winsta0' && live.desktop.toLowerCase() === 'default');
    }
  }, 20_000);

  it('S9-2b: on a non-Default Win32 desktop, install --restart with scripts/open-app.ps1 refuses before closing the app or creating any snapshot', async () => {
    if (process.platform !== 'win32') return;
    expect(typeof releaseRestart.checkCallerDesktop, 'checkCallerDesktop must be exported').toBe('function');
    const realCheck = path.join(repoRoot, 'scripts', 'check-app-ui.ps1');
    const currentDesk = releaseRestart.checkCallerDesktop({ helper: realCheck }) as { ok: boolean; windowStation: string; desktop: string };
    // Live refusal applies only when running from a non-Default desktop (such as WinSta0\exebox-*); S9-2a covers the logic on WinSta0\Default.
    if (currentDesk.ok) return;

    const stage = await makeStage('good');
    fs.writeFileSync(stage.exe, '');
    await openApp(stage);
    nextBuild(stage, 'good', 'v2');

    const baseArgs = restartArgs(stage);
    const openIdx = baseArgs.indexOf('--open-with');
    baseArgs[openIdx + 1] = path.join(repoRoot, 'scripts', 'open-app.ps1');

    const run = runRelease(stage, baseArgs);
    const code = await run.done;
    const out = run.out();

    expect(code, `expected exit 2 refusing hidden desktop before close; output:\n${out}`).toBe(2);
    expect(out).toContain(`${currentDesk.windowStation}\\${currentDesk.desktop}`);
    expect(out).toContain('WinSta0\\Default');
    expect(out).toContain('Nothing was changed.');
    expect(calls(stage), 'closer and opener must never be invoked when desktop check refuses').toEqual([]);
    expect(snapshots(stage), 'zero snapshots must be created when desktop check refuses').toEqual([]);
    expect(await health(stage), 'running stand-in app must remain untouched and healthy').toBeDefined();
  }, 30_000);
});
