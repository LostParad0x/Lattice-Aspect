import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PRESERVE_HOSTS_TTL_MS,
  boundAsync,
  closeBehaviorSummary,
  createPreserveHostsController,
  effectiveCloseBehavior,
  finalizeAppQuit,
  interpretClosePrompt,
} from './quit.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const tsxBin = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

describe('desktop quit finalization (desktop/quit.ts)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs desktop cleanup in order and skips force exit when Electron quits before the grace window', () => {
    vi.useFakeTimers();
    const order: string[] = [];
    let onQuit: (() => void) | undefined;
    const exit = vi.fn();
    const hardExit = vi.fn();

    finalizeAppQuit({
      clearTimers: () => order.push('clearTimers'),
      destroyTray: () => order.push('destroyTray'),
      dropChildren: () => order.push('dropChildren'),
      destroyWindow: () => order.push('destroyWindow'),
      onceQuit: (cb) => { onQuit = cb; },
      quit: () => order.push('quit'),
      exit,
      hardExit,
      forceExitMs: 2_000,
      hardExitMs: 500,
    });

    expect(order).toEqual(['clearTimers', 'destroyTray', 'dropChildren', 'destroyWindow', 'quit']);
    onQuit?.();
    vi.advanceTimersByTime(5_000);
    expect(exit).not.toHaveBeenCalled();
    expect(hardExit).not.toHaveBeenCalled();
  });

  it('invokes app.exit(0) and then hardExit(0) when app.quit() stalls after cleanup finished', () => {
    vi.useFakeTimers();
    const exit = vi.fn();
    const hardExit = vi.fn();

    finalizeAppQuit({
      clearTimers: () => undefined,
      destroyTray: () => undefined,
      dropChildren: () => undefined,
      destroyWindow: () => undefined,
      onceQuit: () => undefined,
      quit: () => undefined,
      exit,
      hardExit,
      forceExitMs: 2_000,
      hardExitMs: 500,
    });

    vi.advanceTimersByTime(1_999);
    expect(exit).not.toHaveBeenCalled();
    expect(hardExit).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(hardExit).not.toHaveBeenCalled();

    vi.advanceTimersByTime(500);
    expect(hardExit).toHaveBeenCalledWith(0);
  });

  it('boundAsync resolves immediately when settled or rejected and resolves at deadline when hung', async () => {
    vi.useFakeTimers();
    await expect(boundAsync(Promise.resolve('ok'), 1_000)).resolves.toBeUndefined();
    await expect(boundAsync(Promise.reject(new Error('boom')), 1_000)).resolves.toBeUndefined();

    let done = false;
    const hung = boundAsync(new Promise(() => undefined), 1_500).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(1_499);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await hung;
    expect(done).toBe(true);
  });

  it('createPreserveHostsController arms with bounded TTL, consumes once for restartDetach, and clears cleanly on manual Quit', async () => {
    let now = 1_000;
    const ctrl = createPreserveHostsController({ ttlMs: 60_000, now: () => now });
    const calls: string[] = [];
    const owned = {
      stop: async () => { calls.push('stop'); },
      restartDetach: async () => { calls.push('restartDetach'); },
    };

    // Unarmed -> Full Quit stop().
    expect(ctrl.isArmed()).toBe(false);
    await ctrl.stopService(owned);
    expect(calls).toEqual(['stop']);

    // Armed -> consumes once and calls restartDetach(); second call falls back to stop().
    calls.length = 0;
    ctrl.arm();
    expect(ctrl.isArmed()).toBe(true);
    await ctrl.stopService(owned);
    expect(calls).toEqual(['restartDetach']);
    expect(ctrl.isArmed()).toBe(false);
    await ctrl.stopService(owned);
    expect(calls).toEqual(['restartDetach', 'stop']);

    // Manual Quit clears before before-quit -> stop().
    calls.length = 0;
    ctrl.arm();
    ctrl.clear();
    expect(ctrl.isArmed()).toBe(false);
    await ctrl.stopService(owned);
    expect(calls).toEqual(['stop']);

    // Expired TTL -> stop().
    calls.length = 0;
    ctrl.arm();
    now += 60_001;
    expect(ctrl.isArmed()).toBe(false);
    await ctrl.stopService(owned);
    expect(calls).toEqual(['stop']);

    // Service without restartDetach -> stop().
    calls.length = 0;
    ctrl.arm();
    await ctrl.stopService({ stop: async () => { calls.push('stop-only'); } });
    expect(calls).toEqual(['stop-only']);
    expect(DEFAULT_PRESERVE_HOSTS_TTL_MS).toBe(60_000);
  });

  it('defaults close behavior to ask and interprets prompt outcomes without persisting on cancel', () => {
    expect(effectiveCloseBehavior(undefined)).toBe('ask');
    expect(effectiveCloseBehavior('tray')).toBe('tray');
    expect(effectiveCloseBehavior('quit')).toBe('quit');

    expect(interpretClosePrompt({ response: 0, checkboxChecked: false })).toEqual({ action: 'tray' });
    expect(interpretClosePrompt({ response: 0, checkboxChecked: true })).toEqual({ action: 'tray', persist: 'tray' });
    expect(interpretClosePrompt({ response: 1, checkboxChecked: false })).toEqual({ action: 'quit' });
    expect(interpretClosePrompt({ response: 1, checkboxChecked: true })).toEqual({ action: 'quit', persist: 'quit' });
    expect(interpretClosePrompt({ response: 2, checkboxChecked: true })).toEqual({ action: 'cancel' });

    const summaries = new Set([closeBehaviorSummary('ask'), closeBehaviorSummary('tray'), closeBehaviorSummary('quit')]);
    expect(summaries.size).toBe(3);
  });

  it('Checkpoint C1 Fault #4 & Item #9: executes desktop/main.ts behaviorally across v2 restart-detach, v2 manual Tray/Window Quit, and v1 packaged updates (v1 update shutdown untouched)', () => {
    type LoggedEvent = { readonly type: string; readonly [k: string]: unknown };

    const runScenario = (opts: {
      readonly scenario: 'v2-quit-loading' | 'v2-quit-error' | 'v2-restart-detach' | 'v2-tray-quit' | 'v2-window-close-quit' | 'v1-packaged-updates';
      readonly channel: 'v1' | 'v2';
      readonly port: number;
      readonly isPackaged?: boolean;
      readonly fakeBundle?: Record<string, unknown> | null;
    }): { readonly status: number | null; readonly stderr: string; readonly events: LoggedEvent[] } => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `lattice-main-behav-${opts.scenario}-`));
      try {
        const fakeRepo = path.join(root, 'repo');
        const fakeData = path.join(root, 'data');
        const fakeAppData = path.join(root, 'appData');
        const fakeProfile = path.join(root, 'profile');
        const eventsFile = path.join(root, 'events.jsonl');
        fs.mkdirSync(path.join(fakeRepo, 'dist', 'server', 'server'), { recursive: true });
        fs.mkdirSync(path.join(fakeRepo, 'dist', 'client'), { recursive: true });
        fs.mkdirSync(fakeData, { recursive: true });
        fs.mkdirSync(fakeAppData, { recursive: true });
        fs.mkdirSync(fakeProfile, { recursive: true });

        fs.writeFileSync(path.join(fakeRepo, 'package.json'), JSON.stringify({ name: 'agentic-os', version: '0.1.0', type: 'module' }));
        fs.writeFileSync(path.join(fakeRepo, 'dist', 'client', 'index.html'), '<!doctype html><title>stub</title>');
        fs.writeFileSync(
          path.join(fakeRepo, 'dist', 'server', 'server', 'config.js'),
          `export function loadConfig(o) { return { dataDir: o.dataDir, port: o.port ?? ${opts.port} }; }\n`,
        );
        fs.writeFileSync(
          path.join(fakeRepo, 'dist', 'server', 'server', 'start.js'),
          `
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
const log = (ev) => fs.appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify(ev) + '\\n');
export async function startServer(o) {
  fs.mkdirSync(o.config.dataDir, { recursive: true });
  fs.writeFileSync(path.join(o.config.dataDir, 'page.key'), crypto.randomBytes(32).toString('base64url') + '\\n', 'utf8');
  log({ type: 'startServer', hasOnPrepareRestartDetach: typeof o.onPrepareRestartDetach === 'function' });
  globalThis.__aosTestPrepareRestartDetach = o.onPrepareRestartDetach;
  return {
    url: 'http://127.0.0.1:' + o.config.port,
    stop: async () => { log({ type: 'owned.stop' }); },
    restartDetach: async () => { log({ type: 'owned.restartDetach' }); },
    quitAndRecordUnresolved: async () => { log({ type: 'owned.quitAndRecordUnresolved' }); },
  };
}
`,
        );

        const electronStub = `
import fs from 'node:fs';
import { EventEmitter } from 'node:events';

const eventsFile = ${JSON.stringify(eventsFile)};
const scenario = ${JSON.stringify(opts.scenario)};
const log = (ev) => fs.appendFileSync(eventsFile, JSON.stringify(ev) + '\\n');

let userDataDir = ${JSON.stringify(fakeProfile)};
const appEmitter = new EventEmitter();
let lastTrayMenu = [];
let mainWin = null;
let finishedExit = false;

function findItem(items, label) {
  for (const item of items || []) {
    if (!item) continue;
    if (item.label === label) return item;
    if (Array.isArray(item.submenu)) {
      const sub = findItem(item.submenu, label);
      if (sub) return sub;
    }
  }
  return null;
}

export const app = {
  isPackaged: ${JSON.stringify(Boolean(opts.isPackaged))},
  getPath: (k) => k === 'appData' ? ${JSON.stringify(fakeAppData)} : k === 'userData' ? userDataDir : ${JSON.stringify(root)},
  setName: () => {},
  setPath: (k, v) => { if (k === 'userData') userDataDir = v; },
  setAppUserModelId: () => {},
  setToastActivatorCLSID: () => {},
  enableSandbox: () => {},
  requestSingleInstanceLock: () => true,
  setAsDefaultProtocolClient: () => true,
  getLoginItemSettings: () => ({ openAtLogin: false }),
  setLoginItemSettings: () => {},
  on: (ev, fn) => { appEmitter.on(ev, fn); return app; },
  once: (ev, fn) => { appEmitter.once(ev, fn); return app; },
  whenReady: () => Promise.resolve(),
  quit: () => {
    log({ type: 'app.quit' });
    let prevented = false;
    appEmitter.emit('before-quit', { preventDefault: () => { prevented = true; } });
    if (!prevented && !finishedExit) {
      finishedExit = true;
      appEmitter.emit('quit');
      log({ type: 'app.quit-completed' });
      process.exit(0);
    }
  },
  exit: (code) => {
    log({ type: 'app.exit', code });
    process.exit(code ?? 0);
  },
};

export class BrowserWindow extends EventEmitter {
  constructor() {
    super();
    this._destroyed = false;
    this.webContents = Object.assign(new EventEmitter(), {
      id: 1,
      mainFrame: { url: 'http://127.0.0.1:${opts.port}/' },
      isDestroyed: () => this._destroyed,
      getURL: () => 'http://127.0.0.1:${opts.port}/',
      send: channel => {
        if (channel !== 'aos:app:quitting') return;
        log({ type: 'page.quitting' });
        ipcMain.emit('aos:app:quit-ready', { sender: this.webContents, senderFrame: {} });
        setTimeout(() => {
          log({ type: 'page.saved' });
          ipcMain.emit('aos:app:quit-ready', { sender: this.webContents, senderFrame: this.webContents.mainFrame });
        }, 15);
      },
      setWindowOpenHandler: () => {},
      setZoomFactor: () => {},
      getZoomFactor: () => 1,
      loadURL: async () => {},
      downloadURL: () => {},
      openDevTools: () => {},
    });
    mainWin = this;
  }
  isDestroyed() { return this._destroyed; }
  isVisible() { return true; }
  isMinimized() { return false; }
  isMaximized() { return false; }
  isFocused() { return true; }
  getBounds() { return { x: 0, y: 0, width: 1200, height: 800 }; }
  setBounds() {}
  setTitle() {}
  setTitleBarOverlay() {}
  setBackgroundColor() {}
  show() {}
  showInactive() {}
  hide() { log({ type: 'window.hide' }); }
  focus() {}
  restore() {}
  maximize() {}
  destroy() { this._destroyed = true; log({ type: 'window.destroy' }); }
  async loadURL() {
    log({ type: 'window.loadURL' });
    const page = { sender: this.webContents, senderFrame: this.webContents.mainFrame };
    if (scenario === 'v2-quit-loading') {
      ipcMain.emit('aos:app:quit-listening', { ...page, senderFrame: {} }, true);
      app.quit();
      return new Promise(() => {});
    }
    ipcMain.emit('aos:app:quit-listening', page, true);
    queueMicrotask(() => {
      setTimeout(() => {
        if (scenario === 'v2-quit-error') {
          this.webContents.emit('did-navigate');
          app.quit();
        } else if (scenario === 'v2-restart-detach') {
          globalThis.__aosTestPrepareRestartDetach?.();
          app.quit();
        } else if (scenario === 'v2-tray-quit') {
          globalThis.__aosTestPrepareRestartDetach?.();
          const quitItem = findItem(lastTrayMenu, 'Quit');
          log({ type: 'tray.quit.found', found: Boolean(quitItem) });
          quitItem?.click?.();
        } else if (scenario === 'v2-window-close-quit') {
          globalThis.__aosTestPrepareRestartDetach?.();
          let closePrevented = false;
          mainWin.emit('close', { preventDefault: () => { closePrevented = true; } });
          log({ type: 'window.close.emitted', closePrevented });
        } else if (scenario === 'v1-packaged-updates') {
          app.quit();
        }
      }, 40);
    });
  }
}

export class WebContentsView {}

export const Menu = {
  buildFromTemplate: (tpl) => ({ __template: tpl }),
  setApplicationMenu: () => {},
};

export class Notification extends EventEmitter {
  static isSupported() { return false; }
  show() {}
}

export class Tray extends EventEmitter {
  constructor() { super(); this._destroyed = false; }
  isDestroyed() { return this._destroyed; }
  setImage() {}
  setToolTip(tip) { log({ type: 'tray.tooltip', tip }); }
  setContextMenu(menu) {
    lastTrayMenu = menu?.__template ?? [];
    log({ type: 'tray.menu', labels: lastTrayMenu.map((m) => m?.label).filter(Boolean) });
  }
  destroy() { this._destroyed = true; log({ type: 'tray.destroy' }); }
}

export const desktopCapturer = { getSources: async () => [] };
export const dialog = {
  showErrorBox: (title, content) => log({ type: 'dialog.error', title, content }),
  showMessageBox: async (_win, msgOpts) => {
    const o = msgOpts ?? _win;
    log({ type: 'dialog.messageBox', message: o?.message, buttons: o?.buttons });
    if (scenario === 'v2-window-close-quit') return { response: 1, checkboxChecked: false };
    return { response: 0, checkboxChecked: false };
  },
  showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
};
export const ipcMain = Object.assign(new EventEmitter(), { handle: () => {} });
export const nativeTheme = { shouldUseDarkColorsForSystemIntegratedUI: true, on: () => {} };
export const screen = {
  getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 }),
  getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 }],
  getDisplayMatching: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
  on: () => {},
};
export const shell = { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} };
export const session = {
  defaultSession: {
    setPermissionRequestHandler: () => {},
    setPermissionCheckHandler: () => {},
    setDisplayMediaRequestHandler: () => {},
    on: () => {},
    cookies: { set: async () => {}, remove: async () => {} },
  },
};
`;

        const updatesStub = `
import fs from 'node:fs';
const log = (ev) => fs.appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify(ev) + '\\n');
export function readBundle() { return ${JSON.stringify(opts.fakeBundle ?? null)}; }
export async function startUpdates(...args) {
  log({ type: 'startUpdates', argCount: args.length, hasThirdArg: args.length >= 3, appId: args[0]?.appId ?? null });
}
`;

        const statusStub = `
export function sameDataFolder(a, b) { return a === b; }
export async function probeService() { return { kind: 'free' }; }
export async function proveService() { return { kind: 'absent' }; }
export async function askProof() { return 'proven'; }
export async function askService() { return { answer: 'proven', start: 'testStartId12345678901' }; }
`;

        const realStartupGuardUrl = `${pathToFileURL(path.join(repoRoot, 'desktop', 'startup-guard.ts')).href}?real=1`;
        const startupGuardStub = `
export * from ${JSON.stringify(realStartupGuardUrl)};
import { resolveDesktopRepoCandidate as realResolve } from ${JSON.stringify(realStartupGuardUrl)};
export function resolveDesktopRepoCandidate(input) {
  return input.cliRepo ?? realResolve(input);
}
`;

        const hookUrl = `data:text/javascript;base64,${Buffer.from(`
          const fakeBundleActive = ${JSON.stringify(Boolean(opts.fakeBundle))};
          export async function resolve(specifier, context, nextResolve) {
            if (specifier === 'electron') return { url: 'stub:electron', shortCircuit: true };
            if ((specifier === './updates.js' || specifier === './updates.ts') && context.parentURL?.includes('/desktop/main.')) {
              return { url: 'stub:updates', shortCircuit: true };
            }
            if (fakeBundleActive && (specifier === './startup-guard.js' || specifier === './startup-guard.ts') && context.parentURL?.includes('/desktop/main.')) {
              return { url: 'stub:startup-guard', shortCircuit: true };
            }
            if ((specifier === '../server/lib/service-status.js' || specifier === '../server/lib/service-status.ts') && context.parentURL?.includes('/desktop/')) {
              return { url: 'stub:service-status', shortCircuit: true };
            }
            return nextResolve(specifier, context);
          }
          export async function load(url, context, nextLoad) {
            if (url === 'stub:electron') return { format: 'module', source: ${JSON.stringify(electronStub)}, shortCircuit: true };
            if (url === 'stub:updates' || (url.includes('/desktop/updates.') && !url.includes('.test.'))) {
              return { format: 'module', source: ${JSON.stringify(updatesStub)}, shortCircuit: true };
            }
            if (url === 'stub:startup-guard') {
              return { format: 'module', source: ${JSON.stringify(startupGuardStub)}, shortCircuit: true };
            }
            if (url === 'stub:service-status' || (url.includes('/server/lib/service-status.') && !url.includes('.test.'))) {
              return { format: 'module', source: ${JSON.stringify(statusStub)}, shortCircuit: true };
            }
            return nextLoad(url, context);
          }
        `).toString('base64')}`;

        const stubLoader = path.join(root, 'register-stub.mjs');
        fs.writeFileSync(stubLoader, `import { register } from 'node:module'; register(${JSON.stringify(hookUrl)});\n`);

        const res = spawnSync(
          process.execPath,
          [
            tsxBin,
            '--import',
            pathToFileURL(stubLoader).href,
            path.join(repoRoot, 'desktop', 'main.ts'),
            '--channel',
            opts.channel,
            '--repo',
            fakeRepo,
            '--data',
            fakeData,
            '--port',
            String(opts.port),
            '--profile',
            fakeProfile,
          ],
          {
            cwd: repoRoot,
            encoding: 'utf8',
            timeout: 25_000,
            windowsHide: true,
            env: {
              ...process.env,
              LATTICE_INSTALL_CHANNEL: opts.channel,
              AGENTIC_OS_JOIN_LINKS: 'off',
            },
          },
        );
        const events = fs.existsSync(eventsFile)
          ? fs.readFileSync(eventsFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as LoggedEvent)
          : [];
        return { status: res.status, stderr: res.stderr, events };
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    };

    // 1. v2 restart-detach: onPrepareRestartDetach is wired, arming calls owned.restartDetach() (not stop()), startUpdates never runs.
    // The previous trial reserves 4890–4895. Reach the restart handler through the real startup guard.
    for (const scenario of ['v2-quit-loading', 'v2-quit-error'] as const) {
      const quit = runScenario({ scenario, channel: 'v2', port: 4899 });
      expect(quit.status, `${quit.stderr} ${JSON.stringify(quit.events)}`).toBe(0);
      expect(quit.events.map(e => e.type), scenario).not.toContain('page.quitting');
      expect(quit.events.map(e => e.type)).toContain('owned.stop');
      expect(quit.events.map(e => e.type)).toContain('app.quit-completed');
    }

    const v2Detach = runScenario({ scenario: 'v2-restart-detach', channel: 'v2', port: 4899 });
    expect(v2Detach.status, `${v2Detach.stderr}\nevents=${JSON.stringify(v2Detach.events)}`).toBe(0);
    expect(v2Detach.events, JSON.stringify(v2Detach.events)).toContainEqual({ type: 'startServer', hasOnPrepareRestartDetach: true });
    expect(v2Detach.events.some((e) => e.type === 'owned.restartDetach'), JSON.stringify(v2Detach.events)).toBe(true);
    expect(v2Detach.events.some((e) => e.type === 'owned.stop')).toBe(false);
    expect(v2Detach.events.some((e) => e.type === 'tray.menu' && Array.isArray(e.labels) && e.labels.includes('Quitting…'))).toBe(true);
    expect(v2Detach.events.some((e) => e.type === 'app.quit-completed')).toBe(true);
    expect(v2Detach.events.some((e) => e.type === 'startUpdates')).toBe(false);

    // 2. v2 manual Tray Quit after arming: clears preserveHosts, calls owned.stop() directly (no close prompt dialog).
    const v2TrayQuit = runScenario({ scenario: 'v2-tray-quit', channel: 'v2', port: 4896 });
    expect(v2TrayQuit.status, v2TrayQuit.stderr).toBe(0);
    expect(v2TrayQuit.events).toContainEqual({ type: 'tray.quit.found', found: true });
    expect(v2TrayQuit.events.filter(e => ['page.quitting', 'page.saved', 'owned.stop'].includes(e.type)).map(e => e.type))
      .toEqual(['page.quitting', 'page.saved', 'owned.stop']);
    expect(v2TrayQuit.events.some((e) => e.type === 'owned.restartDetach')).toBe(false);
    expect(v2TrayQuit.events.some((e) => e.type === 'dialog.messageBox')).toBe(false);

    // 3. v2 window close prompt -> user picks 'Quit completely': clears preserveHosts and calls owned.stop().
    const v2WinClose = runScenario({ scenario: 'v2-window-close-quit', channel: 'v2', port: 4897 });
    expect(v2WinClose.status, v2WinClose.stderr).toBe(0);
    expect(v2WinClose.events.some((e) => e.type === 'dialog.messageBox' && Array.isArray(e.buttons) && e.buttons.includes('Quit completely'))).toBe(true);
    expect(v2WinClose.events.some((e) => e.type === 'owned.stop')).toBe(true);
    expect(v2WinClose.events.some((e) => e.type === 'owned.restartDetach')).toBe(false);

    // 4. v1 packaged shared bundle: NO onPrepareRestartDetach passed to startServer, startUpdates called with 2 args only (no onBeforeUpdateRestart), owned.stop() runs on quit.
    const v1Packaged = runScenario({
      scenario: 'v1-packaged-updates',
      channel: 'v1',
      port: 4898,
      isPackaged: true,
      fakeBundle: { appId: 'app.agentic-os.shared', updates: { owner: 'o', repo: 'r', token: 't', publicKey: 'k' } },
    });
    expect(v1Packaged.status, v1Packaged.stderr).toBe(0);
    expect(v1Packaged.events).toContainEqual({ type: 'startServer', hasOnPrepareRestartDetach: false });
    expect(v1Packaged.events).toContainEqual({ type: 'startUpdates', argCount: 2, hasThirdArg: false, appId: 'app.agentic-os.shared' });
    expect(v1Packaged.events.some((e) => e.type === 'owned.stop')).toBe(true);
    expect(v1Packaged.events.some((e) => e.type === 'owned.restartDetach')).toBe(false);
  }, 60_000);
});
