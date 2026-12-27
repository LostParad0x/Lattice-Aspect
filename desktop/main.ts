import { app, BrowserWindow, Menu, Notification, Tray, desktopCapturer, dialog, ipcMain, nativeTheme, screen, shell, session, type IpcMainEvent, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from 'electron';
import { CaptureChoices, listSources } from './capture.js';
import { spawn } from 'node:child_process';
import gitInstaller from '../shared/git-installer.json' with { type: 'json' };
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appNavigation, AT_LOGIN_ARG, fallbackRepo, LEGACY_REPO, MAX_LAUNCHER_APPS, checkTarget, childAllowed, childKind, clampBox, existingService, hasSwitch, JOIN_SCHEME, openRefusal, parseAppearance, parseSettings, permissionAllowed, popoutAllowed, rescueBox, servicePort, startsQuietly, switchValue, urlAction, validateAppExe, validateRepo, type Appearance, type Box, type CloseBehavior, type DesktopSettings, type DisplayArea, type LauncherApp } from './policy.js';
import { readBundle, startUpdates } from './updates.js';
import { JOIN_CHANNEL, JOIN_SUBSCRIBE, JOIN_UNSUBSCRIBE, JoinLinks, joinHandlerState, joinLinkRegistration } from './join-link.js';
import { requestBackupReview, reviewBackups, reviewInterruptedRestore, type RecoveryApi } from './recovery.js';
import { BrowserManager } from './browser.js';
import { PreviewManager } from './preview.js';
import { parseCollected, showNow } from './notifications.js';
import { prepareWindowsToasts, shellAppName, shellAppUserModelId, toastActivatorId, trayIconFile, windowTitle, windowsToastProblem } from './identity.js';
import { asksForRepository, enforceDesktopStartupOrAbort, installedRuntimeRoot, resolveDesktopRepoCandidate, shouldPersistV2RepoPath } from './startup-guard.js';
import { INSTALL_CHANNEL_ENV, V2_CLIENT_DEV_PORT, V2_SERVICE_PORT, assertV2RuntimeIsolation, v2ChannelEnvDefaults, v2ChannelPaths, type InstallChannel } from '../shared/install-channel.js';
import { describeDisplay, desktopCookieName, parsePlacement, placeOnDisplay, type DisplayInfo, type WindowGeometry, type WindowPlacement } from '../shared/windows.js';
import { pageCookieName, readPageKey } from '../server/lib/page-key.js';
import { askService } from '../server/lib/service-status.js';
import { ServiceLink, serviceCaller, type Transport } from './service-link.js';
import { StartLog } from './start-log.js';
import { DROP_COOKIES_TIMEOUT_MS, boundAsync, closeBehaviorSummary, createPreserveHostsController, effectiveCloseBehavior, finalizeAppQuit, interpretClosePrompt } from './quit.js';
import { LOAD_URL_TIMEOUT_MS, STARTUP_STOP_TIMEOUT_MS, createStartupVisibilityController, raceTimeout } from './startup-visibility.js';
import { PAUSE_LEVEL_ACTION, PAUSE_LEVEL_LABEL, pauseSummary, type PauseForceResult, type PauseSetLevel, type PauseStatus, type PauseWork } from '../shared/pause.js';

const here = path.dirname(fileURLToPath(import.meta.url));
/** An installed build for someone else carries the app and its updates inside it (desktop/updates.ts). */
const appRoot = path.join(here, '..', '..');
const bundle = readBundle(appRoot);
/**
 * The stamp this shell was built with (Issues and Releases A2, shared/build-identity.ts): app-dist/build-stamp.json,
 * written by desktop/package.mjs when release.mjs builds the shell. Read once, at start; a shell built by hand has none.
 * The shell is installed on its own (install --shell), so it is told to the page as its own part, never as the build's.
 */
const shellBuild: { stamp?: string } = (() => {
  try {
    const stamp = (JSON.parse(fs.readFileSync(path.join(here, '..', 'build-stamp.json'), 'utf8')) as { stamp?: unknown }).stamp;
    return typeof stamp === 'string' && /^[0-9a-f]{64}$/.test(stamp) ? { stamp } : {};
  } catch { return {}; }
})();
/**
 * The command line, read for switches only through policy.ts switchArgs (fix pass, 2026-11-22): nothing at or after a
 * `--` or a join link is ever a switch, so a link that Windows split into several arguments cannot add `--dev`,
 * `--profile` or any other switch this shell reads. Read every switch through flag() or devRun, never from process.argv.
 */
const args = process.argv.slice(1);
const flag = (name: string): string | undefined => switchValue(args, name);
const devRun = hasSwitch(args, '--dev');
const HOST_OPT_IN_SWITCHES: ReadonlyArray<readonly [string, string]> = [
  ['--provider-broker', 'LATTICE_NATIVE_PROVIDER_BROKER'],
  ['--runtime-host', 'LATTICE_NATIVE_RUNTIME_HOST'],
  ['--runtime-host', 'LATTICE_NATIVE_RUNTIME_HOST_ROUTE'],
  ['--runtime-host-only', 'LATTICE_NATIVE_RUNTIME_HOST'],
  ['--runtime-host-route', 'LATTICE_NATIVE_RUNTIME_HOST_ROUTE'],
  ['--worktree-pool', 'LATTICE_NATIVE_WORKTREE_POOL'],
  ['--worktree-pool', 'LATTICE_NATIVE_WORKTREE_POOL_USE'],
  ['--worktree-pool-only', 'LATTICE_NATIVE_WORKTREE_POOL'],
  ['--worktree-pool-use', 'LATTICE_NATIVE_WORKTREE_POOL_USE'],
  ['--rooms-compare', 'LATTICE_NATIVE_ROOMS_COMPARE'],
  ['--agent-registry-read', 'LATTICE_NATIVE_AGENT_REGISTRY_READ'],
  // Voice-to-Swarm, its own switch and off by default (2026-12-10): the Swarm engine being on does not turn it on
  ['--voice-swarm', 'LATTICE_NATIVE_VOICE_SWARM'],
];
const HOST_OPT_OUT_SWITCHES: ReadonlyArray<readonly [string, string]> = [
  ['--no-provider-v3', 'LATTICE_NATIVE_PROVIDER_V3'],
  ['--no-provider-broker', 'LATTICE_NATIVE_PROVIDER_BROKER'],
  ['--no-runtime-host', 'LATTICE_NATIVE_RUNTIME_HOST'],
  ['--no-runtime-host', 'LATTICE_NATIVE_RUNTIME_HOST_ROUTE'],
  ['--no-runtime-host-only', 'LATTICE_NATIVE_RUNTIME_HOST'],
  ['--no-runtime-host-route', 'LATTICE_NATIVE_RUNTIME_HOST_ROUTE'],
  ['--no-process-host', 'LATTICE_NATIVE_PROCESS_HOST'],
  ['--no-terminal-host', 'LATTICE_NATIVE_TERMINAL_HOST'],
  ['--no-fs-watch', 'LATTICE_NATIVE_WATCHER'],
  ['--no-orchestration', 'LATTICE_NATIVE_ORCHESTRATION'],
  ['--no-shadow-db', 'LATTICE_NATIVE_SHADOW_DB'],
  ['--no-worktree-pool', 'LATTICE_NATIVE_WORKTREE_POOL'],
  ['--no-worktree-pool', 'LATTICE_NATIVE_WORKTREE_POOL_USE'],
  ['--no-worktree-pool-only', 'LATTICE_NATIVE_WORKTREE_POOL'],
  ['--no-worktree-pool-use', 'LATTICE_NATIVE_WORKTREE_POOL_USE'],
  ['--no-rooms-compare', 'LATTICE_NATIVE_ROOMS_COMPARE'],
  ['--no-agent-registry-read', 'LATTICE_NATIVE_AGENT_REGISTRY_READ'],
  ['--no-voice-swarm', 'LATTICE_NATIVE_VOICE_SWARM'],
];
const hostOptIns = HOST_OPT_IN_SWITCHES.filter(([sw]) => hasSwitch(args, sw)).map(([, envKey]) => envKey);
const hostOptOuts = HOST_OPT_OUT_SWITCHES.filter(([sw]) => hasSwitch(args, sw)).map(([, envKey]) => envKey);

// An explicit test profile isolates Electron storage, single-instance identity and preferences from daily use.
const profile = flag('--profile');
// Packaged channel markers win; any missing/unreadable/disagreeing marker or v2 profile overlap aborts execution
// hard (app.exit(2) + process.exit(2) + throw) with no 'v1' fallback before setName, userData, locks, or protocols (I4, I8, I13, J1, J2).
const startup = enforceDesktopStartupOrAbort(
  { explicit: flag('--channel'), env: process.env, appRoot, appDataDir: () => app.getPath('appData'), profile, shared: !!bundle },
  {
    writeError: (msg) => process.stderr.write(msg),
    showError: (msg) => { if (app.isPackaged) dialog.showErrorBox('Lattice Aspect could not start', msg); },
    appExit: (code) => app.exit(code),
    processExit: (code) => process.exit(code),
  },
);
const installChannel: InstallChannel = startup.channel;
const appDisplayName = shellAppName(installChannel);
// The name people read is Lattice Aspect; the profile folder and Windows
// identity are set outright here before anything reads a path, takes the single-instance lock, or opens a session.
app.setName(appDisplayName);
app.setPath('userData', startup.userData);
/** What each start did, for someone whose copy does not open (start-log.ts, 2026-12-23): <profile>\logs\start.log. */
const startLog = new StartLog(path.join(startup.userData, 'logs', 'start.log'));
process.on('uncaughtExceptionMonitor', (err) => startLog.error('an error nothing caught', err));
app.setAppUserModelId(shellAppUserModelId({ bundleAppId: bundle?.appId, channel: installChannel }));
// Capture explicit overrides before v2ChannelEnvDefaults fills in the installed data folder.
const isolatedToasts = !!(devRun || profile || flag('--data') || process.env.AGENTIC_OS_DATA || process.env.AGENTIC_OS_DATA_DIR);
const toastId = toastActivatorId(installChannel, !!bundle);
if (process.platform === 'win32') app.setToastActivatorCLSID(toastId);
app.enableSandbox();

let window: BrowserWindow | undefined;
/** The shared call's screen or window picks, one per page, each used once (desktop/capture.ts). */
const captureChoices = new CaptureChoices();
let tray: Tray | undefined;
type OwnedService = { stop: () => Promise<void>; restartDetach?: () => Promise<void>; quitAndRecordUnresolved?: () => Promise<void>; usePickedGit?: (file: string) => void };
let owned: OwnedService | undefined;
let startingService: Promise<OwnedService | undefined> | undefined;
async function settlePendingStart(): Promise<OwnedService | undefined> {
  if (owned) return owned;
  const pendingStart = startingService;
  if (!pendingStart) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const started = await Promise.race([
      pendingStart,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), STARTUP_STOP_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    if (started && !owned) owned = started;
    return owned;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
const preserveHosts = createPreserveHostsController();
let quitting = false;
let finished = false;
let ready = false;
// Only the workspace registers a save handler. The startup and error pages cannot acknowledge Quit.
let quitFrame: IpcMainEvent['senderFrame'] = null;
let attached = false;
let origin = '';
let repo = '';
let installedRoot: string | undefined;
let recoveryDir: string | undefined;
const recoveryModule = (): Promise<RecoveryApi> => import(pathToFileURL(path.join(repo, 'dist/server/server/db/lattice-recovery.js')).href);
let settings: DesktopSettings = {};
const settingsFile = path.join(app.getPath('userData'), 'desktop.json');
// brand/ is where these come from (scripts/brand-assets.mjs): the windows take the .ico (Windows picks the size it
// needs), notifications the 256 px picture, the tray the mark made for the taskbar's own light or dark
const assets = path.join(here, '..', '..', 'desktop', 'assets');
const icon = path.join(assets, 'icon.png');
const windowIcon = path.join(assets, 'icon.ico');
const trayIcon = () => path.join(assets, trayIconFile(nativeTheme.shouldUseDarkColorsForSystemIntegratedUI));
// The window's own title bar is the page's top bar; Windows draws the caption buttons over its right end.
const TITLE_BAR = { color: '#0e0f12', symbolColor: '#c9ccd2', height: 44 };
/**
 * The colours the main window's page last gave its native surfaces (Theme Studio, 2026-11-20; parseAppearance), and the
 * zoom it last set: the title bar is drawn from both, so a later zoom keeps the theme's colours and a later theme keeps
 * the zoom's height. A popout opened after takes the same background before its page paints. Until the page says, the
 * literals above (Signal's look) stand: the shell cannot know the theme before the page runs.
 */
let appearance: Appearance | undefined;
let overlayZoom = 1;
const titleBarOverlay = () => ({ color: appearance?.titleBar ?? TITLE_BAR.color, symbolColor: appearance?.symbol ?? TITLE_BAR.symbolColor, height: Math.round(TITLE_BAR.height * overlayZoom) });
/** Windows the page opened, by frame name: panels in their own windows (Dockview popouts) and workspace windows. */
const popouts = new Map<string, BrowserWindow>();
/**
 * What the page is told about its windows: the main window maximized and focused (as before), and for every window by
 * name whether it is shown (not hidden, not minimized) and, since 2026-11-06, whether it has the keyboard focus. "Done
 * until seen" counts a conversation as looked at only in a window that is both (client/src/workspaces/DockHost.tsx).
 */
function windowState() {
  const live = (w: BrowserWindow | undefined) => !!w && !w.isDestroyed();
  const visible = (w: BrowserWindow | undefined) => live(w) && w!.isVisible() && !w!.isMinimized();
  const focused = (w: BrowserWindow | undefined) => visible(w) && w!.isFocused();
  const each = (f: (w: BrowserWindow | undefined) => boolean) => Object.fromEntries([['main', f(window)], ...[...popouts].map(([name, w]) => [name, f(w)])]);
  return { maximized: live(window) && window!.isMaximized(), focused: live(window) && window!.isFocused(), visibility: each(visible), focus: each(focused) };
}
function sendWindowState() { if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('aos:window:state', windowState()); }

// ---------------------------------------------------------------- windows on several monitors (docs/MULTI-MONITOR.md)

/** The displays connected now, the primary first (the order the rescue rules expect). */
function displayAreas(): DisplayArea[] {
  const primary = screen.getPrimaryDisplay();
  return [primary, ...screen.getAllDisplays().filter((d) => d.id !== primary.id)].map((d) => ({ id: d.id, workArea: d.workArea }));
}
function appWindows(): Array<[string, BrowserWindow]> {
  const list: Array<[string, BrowserWindow]> = window && !window.isDestroyed() ? [['main', window]] : [];
  for (const [name, w] of popouts) if (!w.isDestroyed()) list.push([name, w]);
  return list;
}
/** Where a window is: its restored box (a maximized or minimized window keeps the one it comes back to) and its monitor. */
function geometryOf(name: string, w: BrowserWindow): WindowGeometry {
  const bounds = w.isMaximized() || w.isMinimized() ? w.getNormalBounds() : w.getBounds();
  const d = screen.getDisplayMatching(w.isMinimized() ? bounds : w.getBounds());
  // its monitor described by more than the id Windows may hand to another one (2026-11-06, shared/windows.ts)
  const all = displayList();
  const info = all.find((x) => x.id === d.id);
  return { name, bounds, workArea: d.workArea, displayId: d.id, scaleFactor: d.scaleFactor, maximized: w.isMaximized(), ...(info ? { monitor: describeDisplay(info, all) } : {}) };
}
let geometryTimer: NodeJS.Timeout | undefined;
let attachedLinkTimer: NodeJS.Timeout | undefined;
let remoteTimer: NodeJS.Timeout | undefined;
let pauseTimer: NodeJS.Timeout | undefined;
let notificationsTimer: NodeJS.Timeout | undefined;
/** Tells the page where every window is now (it scales each window for its own monitor and saves popout places). */
function sendGeometry(): void {
  clearTimeout(geometryTimer);
  geometryTimer = setTimeout(() => {
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('aos:windows:geometry', appWindows().map(([n, w]) => geometryOf(n, w)));
  }, 120);
}
/** Moves a window; a move onto a monitor with other scaling can land at the wrong size once, so it is checked. */
function moveTo(w: BrowserWindow, box: Box): void {
  w.setBounds(box);
  const now = w.getBounds();
  if (now.width !== box.width || now.height !== box.height) w.setBounds(box);
}
/**
 * Where a saved place lands now (2026-11-06): its monitor found by id, else by its descriptor (shared/windows.ts
 * `placeOnDisplay`), and kept reachable by the rescue rules; a monitor nothing matches is rescued as before.
 */
function landing(p: WindowPlacement): Box {
  const at = placeOnDisplay(p, displayList());
  return rescueBox(at.bounds, displayAreas(), at.displayId);
}
/** A window put at a saved place: on its monitor when that is connected (else one that is), restored, maximized if it was. */
function placeWindow(w: BrowserWindow, p: WindowPlacement): void {
  if (w.isMinimized()) w.restore();
  if (w.isMaximized()) w.unmaximize();
  moveTo(w, landing(p));
  if (p.maximized) w.maximize();
}
/** The monitors connected now, the primary first, for choosing where a preset's window goes (2026-11-03). */
function displayList(): DisplayInfo[] {
  const primary = screen.getPrimaryDisplay();
  return [primary, ...screen.getAllDisplays().filter((d) => d.id !== primary.id)].map((d) => ({ id: d.id, bounds: d.bounds, workArea: d.workArea, scaleFactor: d.scaleFactor, primary: d.id === primary.id, label: (d.label ?? '').slice(0, 80) }));
}
/** After a monitor is unplugged, plugged in or rescaled: any window that can no longer be reached comes back. */
function rescueWindows(): void {
  const displays = displayAreas();
  for (const [, w] of appWindows()) {
    // Windows itself moves maximized windows; a minimized one is checked when it is restored
    if (w.isMaximized() || w.isMinimized()) continue;
    const b = w.getBounds();
    const next = rescueBox(b, displays);
    if (next.x !== b.x || next.y !== b.y || next.width !== b.width || next.height !== b.height) moveTo(w, next);
  }
  sendGeometry();
}
let placementTimer: NodeJS.Timeout | undefined;
/** The main window's place, kept in desktop.json for the next start (popouts keep theirs in the workspace's layout). */
function saveMainPlacement(): void {
  clearTimeout(placementTimer);
  placementTimer = setTimeout(() => {
    if (!window || window.isDestroyed() || window.isMinimized()) return;
    const g = geometryOf('main', window);
    settings.mainWindow = { bounds: g.bounds, displayId: g.displayId, maximized: g.maximized, ...(g.monitor ? { monitor: g.monitor } : {}) };
    try { saveSettings(); } catch { /* the place is a convenience; the next move tries again */ }
  }, 800);
}
/**
 * Flush pending edits even with no popouts. Before Quit the page saves its arrangement (otherwise Dockview docks each closing
 * popout back into the main window and that would be saved, losing the windows on the next start). At most 2 s.
 */
function pageQuitting(): Promise<void> {
  const wc = window && !window.isDestroyed() ? window.webContents : undefined;
  if (!wc || wc.isDestroyed() || !quitFrame || quitFrame !== wc.mainFrame) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      ipcMain.removeListener('aos:app:quit-ready', onReady);
      wc.removeListener('did-navigate', done);
      wc.removeListener('render-process-gone', done);
      wc.removeListener('destroyed', done);
      resolve();
    };
    const onReady = (event: IpcMainEvent) => { if (event.sender === wc && fromApp(event)) done(); };
    const timer = setTimeout(done, 2000);
    ipcMain.on('aos:app:quit-ready', onReady);
    wc.once('did-navigate', done);
    wc.once('render-process-gone', done);
    wc.once('destroyed', done);
    try { wc.send('aos:app:quitting'); } catch { done(); }
  });
}
function watchGeometry(w: BrowserWindow, isMain: boolean): void {
  for (const ev of ['move', 'resize', 'maximize', 'unmaximize', 'show'] as const) w.on(ev as 'move', () => { sendGeometry(); if (isMain) saveMainPlacement(); });
  // a window restored onto a monitor that went away while it was minimized comes back where it can be reached
  w.on('restore', () => {
    if (!w.isMaximized()) {
      const b = w.getBounds();
      const next = rescueBox(b, displayAreas());
      if (next.x !== b.x || next.y !== b.y || next.width !== b.width || next.height !== b.height) moveTo(w, next);
    }
    sendGeometry();
  });
}
let servicePortNumber = installChannel === 'v2' ? V2_SERVICE_PORT : 4871;
// Browser panel pages: never this app's service (its port, v1 and v2 service/dev/stand-in/remote ports)
const browsers = new BrowserManager({
  servicePorts: () => [...new Set([servicePortNumber, servicePortNumber + 2, 4870, 4871, 4872, 4873, 4874, 4875, 4890, 4891, 4892, 4893, 4894, 4895, 4920, 4921, 4922, 4923, 4924, 4925])],
  notify: (s) => window?.webContents.send('aos:browser:state', s),
  key: (id, key) => window?.webContents.send('aos:browser:key', { id, key }),
  windowFor: (name) => (name === 'main' ? window : popouts.get(name)),
  // a join link met on a web page in the panel is refused: nothing reaches the page or the window (desktop/join-link.ts)
  webJoinLink: () => joinLinks.fromWebContent(),
});
// Shared project previews (package P3): another person's app through this PC's loopback tunnel, each in its own sandboxed
// view and in-memory session, never the app's service ports (desktop/preview.ts)
const previews = new PreviewManager({
  servicePorts: () => [...new Set([servicePortNumber, servicePortNumber + 2, servicePortNumber + 4, 4870, 4871, 4872, 4873, 4874, 4875, 4890, 4891, 4892, 4893, 4894, 4895, 4920, 4921, 4922, 4923, 4924, 4925])],
  notify: (s) => window?.webContents.send('aos:preview:state', s),
  windowFor: (name) => (name === 'main' ? window : popouts.get(name)),
});

function showExistingWindow(): void {
  quietLaunch = false;
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  if (!window.isMaximized() && !window.isMinimized()) {
    const b = window.getBounds();
    const next = rescueBox(b, displayAreas());
    if (next.x !== b.x || next.y !== b.y || next.width !== b.width || next.height !== b.height) moveTo(window, next);
  }
  window.show();
  if (typeof window.moveTop === 'function') window.moveTop();
  window.focus();
}
function show(): void {
  quietLaunch = false;
  visibility.requestShow();
}
/** Decided once as the app starts (policy.ts startsQuietly): the first show then takes no focus. */
let quietLaunch = false;
/**
 * The first show as the app starts: without taking focus when starting quietly or at login. Windows activates a window it
 * maximizes, so a window last maximized comes up filling its monitor's work area instead, and maximizes when first used.
 */
function showAtLaunch(): void {
  if (!window || window.isDestroyed()) throw new Error('Main window could not be created.');
  if (!quietLaunch || visibility.hasPendingShow()) {
    if (!visibility.flushPendingShow()) showExistingWindow();
  } else {
    if (window.isMinimized()) window.restore();
    window.showInactive();
  }
  if (window.isDestroyed() || !window.isVisible()) throw new Error('Main window was created but did not become visible.');
}
/**
 * Join links for Shared projects (S1, 2026-11-22; desktop/join-link.ts): from the command line at launch, from a second
 * launch while the app runs, or from the app's own page. Each is passed to the page, which shows the join preview;
 * nothing is joined here. Only one from Windows brings the window forward, at most once every few seconds; one met on a
 * web page in the Browser panel is refused. Only the outcome is logged, never the link: it carries a secret.
 */
const registerLinks = joinLinkRegistration({ packaged: app.isPackaged, profile: !!profile, env: process.env.AGENTIC_OS_JOIN_LINKS, channel: installChannel });
const protocolOwner = {
  ours: () => app.isDefaultProtocolClient(JOIN_SCHEME),
  owner: () => app.getApplicationNameForProtocol(`${JOIN_SCHEME}://`),
};
const joinLinks = new JoinLinks({
  now: Date.now,
  log: (line) => console.info(line),
  show,
  send: (payload) => {
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return false;
    window.webContents.send(JOIN_CHANNEL, payload);
    return true;
  },
  schedule: (fn, ms) => void setTimeout(fn, ms).unref(),
});
/** Whether this start was opened by a join link: it then comes up in front, never quietly. */
let launchedByLink = false;

/** The login item, with its argument; an older one without it is read (and cleared) too. */
const LOGIN_ITEMS = [{ path: process.execPath, args: [AT_LOGIN_ARG] }, { path: process.execPath, args: [] as string[] }];
const loginItemOn = () => LOGIN_ITEMS.some((o) => app.getLoginItemSettings(o).openAtLogin);

function saveSettings(): void {
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  const tmp = `${settingsFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n');
  fs.renameSync(tmp, settingsFile);
}

/** Run from a source checkout: only then are a repository and a developer's words offered (startup-guard.ts). */
const developer = asksForRepository({ packaged: app.isPackaged, bundle: !!bundle, appRoot });

async function chooseRepository(): Promise<void> {
  const result = await dialog.showOpenDialog({ title: `Choose the ${appDisplayName} repository`, ...(repo ? { defaultPath: repo } : {}), properties: ['openDirectory'] });
  if (result.canceled || !result.filePaths[0]) return;
  try {
    const picked = validateRepo(result.filePaths[0]);
    if (installChannel === 'v2') {
      assertV2RuntimeIsolation({ channel: 'v2', repoDir: picked, v1RepoDirs: [LEGACY_REPO], env: process.env });
    }
    if (installedRoot) settings.installedRepoPath = picked;
    else settings.repoPath = picked;
    saveSettings();
    await dialog.showMessageBox({ type: 'info', message: `Repository saved. Quit and reopen ${appDisplayName} to use it.`, detail: 'The app does not move or copy data. The selected repository must be trusted: its built server runs locally.' });
  } catch (err) { dialog.showErrorBox('Repository unavailable', (err as Error).message); }
}

/**
 * The remote door's switch in the tray (2026-10-22; docs/REMOTE-COMPANION.md), through the service's own local route with
 * the page's origin and this start's approval token, as the Settings switch does. Unknown (an older service): left out.
 */
let remote: { enabled: boolean; listening: boolean } | undefined;
/**
 * The window's link to the service (desktop/service-link.ts; review of claude/upgrade-sec-reads, findings 3 and 4): the
 * window and this process's own calls hold the page's credential for this start of the service, never the page key, and
 * for a service this shell attached to, nothing is sent unless the service proved it holds the key just before. Set in
 * launch().
 */
let link: ServiceLink | undefined;
/** One request to the service over this origin, with the credential the link gave it; a time limit of 10 s. */
const transport: Transport = (r) => new Promise((resolve, reject) => {
  const url = new URL(r.route, origin);
  const req = http.request({ host: url.hostname, port: url.port, method: r.method, path: url.pathname, timeout: 10_000, headers: { origin, cookie: r.cookie, ...r.headers, ...(r.body ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(r.body)) } : {}) } }, (res) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => (text += chunk));
    res.on('end', () => resolve({ status: res.statusCode ?? 500, text }));
  });
  req.on('timeout', () => req.destroy(new Error('The service did not answer.')));
  req.on('error', reject);
  req.end(r.body);
});
function serviceCall<T>(method: string, route: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  if (!link) return Promise.reject(new Error('The service is not open yet.'));
  return serviceCaller(link, transport)<T>(method, route, body, headers);
}
/** A module the service said is switched off (upgrade plan 5.2): not asked again while this app runs, since a module is
 * switched on only by a restart, which restarts this app too. */
const modulesOff = new Set<string>();
const offAnswer = (err: unknown, id: string) => { if ((err as { code?: string })?.code === 'MODULE_OFF') modulesOff.add(id); };
function clearDesktopTimers(): void {
  if (geometryTimer) { clearTimeout(geometryTimer); geometryTimer = undefined; }
  if (placementTimer) { clearTimeout(placementTimer); placementTimer = undefined; }
  if (attachedLinkTimer) { clearInterval(attachedLinkTimer); attachedLinkTimer = undefined; }
  if (remoteTimer) { clearInterval(remoteTimer); remoteTimer = undefined; }
  if (pauseTimer) { clearInterval(pauseTimer); pauseTimer = undefined; }
  if (notificationsTimer) { clearInterval(notificationsTimer); notificationsTimer = undefined; }
}
let closePromptOpen = false;
function setCloseBehavior(mode: CloseBehavior): void {
  if (mode === 'ask') delete settings.closeBehavior;
  else settings.closeBehavior = mode;
  try { saveSettings(); } catch (err) { dialog.showErrorBox('Not saved', (err as Error).message); }
  menus();
}
function closeBehaviorSubmenu(): MenuItemConstructorOptions {
  const mode = effectiveCloseBehavior(settings.closeBehavior);
  return {
    label: 'When closing window',
    submenu: [
      { label: 'Ask every time', type: 'radio', checked: mode === 'ask', click: () => setCloseBehavior('ask') },
      { label: 'Minimize to tray', type: 'radio', checked: mode === 'tray', click: () => setCloseBehavior('tray') },
      { label: 'Quit completely', type: 'radio', checked: mode === 'quit', click: () => setCloseBehavior('quit') },
    ],
  };
}
async function handleWindowClose(): Promise<void> {
  if (finished || quitting || !window || window.isDestroyed()) return;
  const mode = effectiveCloseBehavior(settings.closeBehavior);
  if (mode === 'tray') { window.hide(); return; }
  if (mode === 'quit') { preserveHosts.clear(); app.quit(); return; }
  if (closePromptOpen) return;
  closePromptOpen = true;
  try {
    const result = await dialog.showMessageBox(window, {
      type: 'question',
      message: `Close ${appDisplayName}?`,
      detail: 'Minimize to the tray to keep Lattice Aspect and your agents running, or quit to stop everything the app started and exit.',
      buttons: ['Minimize to tray', 'Quit completely', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
      checkboxLabel: 'Remember my choice',
      checkboxChecked: false,
    });
    if (finished || quitting) return;
    const outcome = interpretClosePrompt(result);
    if (outcome.persist) setCloseBehavior(outcome.persist);
    if (outcome.action === 'tray' && window && !window.isDestroyed()) window.hide();
    else if (outcome.action === 'quit') { preserveHosts.clear(); app.quit(); }
  } finally {
    closePromptOpen = false;
  }
}
function setTrayQuitting(): void {
  if (!tray || tray.isDestroyed()) return;
  tray.setToolTip(`${appDisplayName} — quitting…`);
  tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Quitting…', enabled: false }]));
}
function completeQuit(exitCode = 0): void {
  finalizeAppQuit({
    clearTimers: clearDesktopTimers,
    destroyTray: () => { if (tray && !tray.isDestroyed()) tray.destroy(); tray = undefined; },
    dropChildren,
    destroyWindow: () => { if (window && !window.isDestroyed()) window.destroy(); },
    onceQuit: (cb) => { app.once('quit', cb); },
    quit: () => app.quit(),
    exit: (code) => app.exit(code),
    hardExit: (code) => process.exit(code),
    exitCode,
  });
}

let displayListenersBound = false;
let nativeThemeListenerBound = false;
function createMainWindow(): BrowserWindow {
  const last = settings.mainWindow;
  const placed = last ? landing(last) : undefined;
  const created = new BrowserWindow({
    ...(placed ? { x: placed.x, y: placed.y, width: Math.max(1000, placed.width), height: Math.max(700, placed.height) } : { width: 1600, height: 1000 }),
    minWidth: 1000,
    minHeight: 700,
    show: false,
    backgroundColor: '#0a0b0d',
    icon: windowIcon,
    title: windowTitle(attached, installChannel),
    titleBarStyle: 'hidden',
    titleBarOverlay: TITLE_BAR,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
      preload: path.join(here, 'preload.cjs'),
    },
  });
  window = created;
  created.on('page-title-updated', (event) => event.preventDefault());
  created.on('maximize', sendWindowState); created.on('unmaximize', sendWindowState); created.on('focus', sendWindowState); created.on('blur', sendWindowState);
  created.on('show', sendWindowState); created.on('hide', sendWindowState); created.on('minimize', sendWindowState); created.on('restore', sendWindowState);
  if (last?.maximized && quietLaunch) {
    const area = screen.getDisplayMatching(created.getBounds()).workArea;
    created.setBounds(area);
    created.once('focus', () => { if (!created.isDestroyed()) created.maximize(); });
  } else if (last?.maximized) created.maximize();
  watchGeometry(created, true);
  if (!displayListenersBound) {
    displayListenersBound = true;
    screen.on('display-added', rescueWindows);
    screen.on('display-removed', rescueWindows);
    screen.on('display-metrics-changed', rescueWindows);
  }
  // popout windows go and come back with the main window (Close hides it to the tray)
  created.on('hide', () => { for (const p of popouts.values()) if (!p.isDestroyed()) p.hide(); });
  created.on('show', () => { for (const p of popouts.values()) if (!p.isDestroyed()) p.showInactive(); });
  created.on('close', (event) => {
    if (finished) return;
    event.preventDefault();
    if (!quitting) void handleWindowClose();
  });
  // Best effort during Windows logout; never veto the user's OS session shutdown.
  created.on('query-session-end', () => app.quit());
  const contents = created.webContents;
  contents.on('will-attach-webview', (event) => event.preventDefault());
  // a join link in the app's own page: never loaded, never handed to Windows, only checked and passed on (policy.ts)
  contents.on('will-navigate', (event, url) => {
    if (appNavigation(url, origin, { join: (u) => joinLinks.fromUrl(u, 'app-page'), external: (u) => void openExternal(u) }) !== 'allow') event.preventDefault();
  });
  contents.on('will-frame-navigate', (event) => { if (!event.isMainFrame) event.preventDefault(); });
  contents.on('will-redirect', (event, url) => { if (urlAction(url, origin) !== 'internal') event.preventDefault(); });
  contents.on('did-start-navigation', (details) => { if (details.isMainFrame && !details.isSameDocument && ready) dropChildren(); });
  // a new page (a reload) subscribes again before it is handed a join link; on commit, not on start, because a
  // navigation can start and then be cancelled by will-navigate (a clicked join link is), leaving the same page
  const forgetPage = () => {
    if (window === created) quitFrame = null;
    joinLinks.unsubscribe();
  };
  contents.on('did-navigate', forgetPage);
  contents.on('render-process-gone', (_event, gone) => { startLog.write('a page ended', `${gone.reason}, code ${gone.exitCode}`); forgetPage(); dropChildren(); });
  contents.on('did-create-window', (child, details) => adoptPopout(child, details.frameName, details.url));
  contents.setWindowOpenHandler(({ url, frameName }) => {
    // a panel or a workspace moved to its own window: the app's blank popout page only (the main page fills it)
    if (popoutAllowed(url, frameName, origin) && childAllowed(frameName, popouts.keys())) {
      const min = childKind(frameName) === 'workspace' ? { minWidth: 640, minHeight: 420 } : { minWidth: 320, minHeight: 200 };
      // before its page paints it shows the background the main window's theme last gave (Signal's until then); it
      // still has no preload and no bridge
      return { action: 'allow', overrideBrowserWindowOptions: { backgroundColor: appearance?.background ?? '#0a0b0d', icon: windowIcon, autoHideMenuBar: true, ...min, title: appDisplayName, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, webviewTag: false, allowRunningInsecureContent: false } } };
    }
    if (urlAction(url, origin) === 'join') joinLinks.fromUrl(url, 'app-page');
    else if (urlAction(url, origin) === 'internal' && new URL(url).pathname === '/api/export') contents.downloadURL(url);
    else if (urlAction(url, origin) === 'internal') void contents.loadURL(url);
    else void openExternal(url);
    return { action: 'deny' };
  });
  return created;
}

const visibility = createStartupVisibilityController({
  developer,
  hasLiveWindow: () => Boolean(window && !window.isDestroyed()),
  showExistingWindow,
  recreateWindow: () => {
    try {
      const recreated = createMainWindow();
      if (origin) void recreated.loadURL(origin).catch(() => undefined);
      showExistingWindow();
    } catch (err) {
      dialog.showErrorBox(`${appDisplayName} window error`, err instanceof Error ? err.message : String(err));
    }
  },
  destroyUi: () => {
    clearDesktopTimers();
    if (tray && !tray.isDestroyed()) tray.destroy();
    tray = undefined;
    dropChildren();
    if (window && !window.isDestroyed()) {
      window.hide();
      window.destroy();
    }
  },
  showError: (title, text) => {
    startLog.write(title, text);
    const detail = `${text}\n\nWhat happened is saved in ${startLog.file}. If you ask for help, send that file.`;
    if (!recoveryDir || attached || !fs.existsSync(path.join(recoveryDir, 'lattice', 'backups'))) {
      dialog.showErrorBox(title, detail);
      return;
    }
    const choice = dialog.showMessageBoxSync({ type: 'error', message: title, detail: detail + '\n\nYou can review local database backups before the next start.',
      buttons: ['Quit', 'Review backups on next start'], defaultId: 0, cancelId: 0 });
    if (choice === 1) { settings.reviewBackups = true; saveSettings(); }
  },
  promptRepoChoice: async () => {
    const choice = await dialog.showMessageBox({ type: 'error', message: 'Choose a repository or quit?', buttons: ['Quit', 'Choose repository'], defaultId: 0, cancelId: 0 });
    if (choice.response === 1) await chooseRepository();
  },
  stopService: async () => {
    preserveHosts.clear();
    const stop = async () => {
      const svc = await settlePendingStart();
      if (svc) await svc.stop();
    };
    await (link ? link.release(stop) : stop());
  },
  completeQuit: (exitCode) => {
    finished = true;
    completeQuit(exitCode);
  },
});

async function refreshRemote(): Promise<void> {
  if (quitting || finished) return;
  if (modulesOff.has('remote')) return;
  let next: typeof remote;
  try {
    const s = await serviceCall<{ enabled: boolean; door: { listening: boolean } }>('GET', '/api/remote/status');
    next = { enabled: s.enabled, listening: s.door.listening };
  } catch (err) { offAnswer(err, 'remote'); next = undefined; }
  if (quitting || finished) return;
  if (JSON.stringify(next) === JSON.stringify(remote)) return;
  remote = next;
  if (tray && !tray.isDestroyed()) menus();
}
async function setRemote(on: boolean): Promise<void> {
  if (on) {
    const choice = await dialog.showMessageBox({ type: 'question', message: 'Turn on remote access?', detail: 'Tailscale Serve can then forward devices on your tailnet to Lattice Aspect. Only devices you approve in Settings get in. A paired device can do anything you can do on this PC, including using terminals and deleting things.', buttons: ['Cancel', 'Turn on'], defaultId: 0, cancelId: 0 });
    if (choice.response !== 1) { menus(); return; }
  }
  try {
    await serviceCall('POST', '/api/remote/switch', { enabled: on }, await approvalHeaders());
  } catch (err) { dialog.showErrorBox('Remote access', (err as Error).message); }
  await refreshRemote();
  menus();
}

/**
 * Pause everything in the tray and the app menu (upgrade plan 1.2, 2026-11-10): the same levels as the top bar's control,
 * through the same local routes, with the page's origin, the page key and this start's approval token. The state is the
 * service's one answer (GET /api/pause), read every 15 s and after each change. Hold, Drain and Release act at once.
 * Cancel asks first. Force asks first in a dialog that lists exactly what would end and what would not, and names only
 * the listed pieces in its request; the service checks each one's ownership again. Unknown (an older service): left out.
 */
let pauseState: PauseStatus | undefined;
const pauseSign = (s?: PauseStatus) => (s ? `${s.level}|${s.by ?? ''}|${JSON.stringify(s.counts)}|${s.work.filter((w) => w.force?.ok).length}` : '');
const inFlightOf = (s: PauseStatus): PauseWork[] => s.work.filter((w) => w.state === 'running' || w.state === 'draining' || w.state === 'cancelling');
/** A list for a dialog: at most twelve lines, and how many more. */
const listed = (lines: string[]) => `${lines.slice(0, 12).map((l) => `• ${l}`).join('\n')}${lines.length > 12 ? `\n… and ${lines.length - 12} more` : ''}`;
async function refreshPause(): Promise<void> {
  if (quitting || finished) return;
  let next: PauseStatus | undefined;
  try {
    const got = await serviceCall<PauseStatus>('GET', '/api/pause');
    next = got && typeof got.level === 'string' && Array.isArray(got.work) && !!got.counts ? got : undefined;
  } catch { next = undefined; }
  if (quitting || finished) return;
  const changed = pauseSign(next) !== pauseSign(pauseState);
  pauseState = next;
  if (changed && tray && !tray.isDestroyed()) menus();
}
async function setPause(level: PauseSetLevel): Promise<void> {
  const before = pauseState;
  if (level === 'cancel' && before) {
    const flying = inFlightOf(before);
    const choice = await dialog.showMessageBox({ type: 'question', message: flying.length ? `Ask ${flying.length} piece${flying.length === 1 ? '' : 's'} of work to stop?` : 'Set the pause to Cancel?', detail: `${flying.length ? `${listed(flying.map((w) => w.title))}\n\n` : 'Nothing is running now. '}Each one is asked to stop in the way its AI tool allows. Nothing is ended by force. A message waiting behind an agent’s reply is cancelled with it, and its text is kept. Nothing cancelled starts again unless you start it.`, buttons: ['Not now', flying.length ? 'Ask them to stop' : 'Set this level'], defaultId: 0, cancelId: 0 });
    if (choice.response !== 1) { menus(); return; }
  }
  try {
    pauseState = await serviceCall<PauseStatus>('POST', '/api/pause/level', { level, via: 'tray' }, await approvalHeaders());
  } catch (err) { dialog.showErrorBox('Pause everything', (err as Error).message); }
  await refreshPause();
  menus();
}
async function forcePause(): Promise<void> {
  // the newest list is what is confirmed
  await refreshPause();
  const s = pauseState;
  if (!s) return;
  const flying = inFlightOf(s), can = flying.filter((w) => w.force?.ok).slice(0, 12), cannot = flying.filter((w) => !w.force?.ok);
  const more = flying.filter((w) => w.force?.ok).length - can.length;
  const notEnded = cannot.length ? `\n\nNot stopped:\n${listed(cannot.map((w) => `${w.title}: ${w.force?.why ?? 'it can’t be forced to stop'}`))}` : '';
  if (!can.length) {
    await dialog.showMessageBox({ type: 'info', message: 'Nothing can be forced to stop now.', detail: flying.length ? notEnded.trim() : 'Nothing is running.', buttons: ['OK'] });
    return;
  }
  const choice = await dialog.showMessageBox({ type: 'warning', message: `Force ${can.length} program${can.length === 1 ? '' : 's'} to stop?`, detail: `These stop, and the work they were doing is lost:\n${can.map((w) => `• ${w.title}: ${w.force?.ends ?? 'its program'}`).join('\n')}${more > 0 ? `\n${more} more can be stopped. Ask again for those.` : ''}${notEnded}\n\nThe app stops only programs it started and can confirm, and checks each one again just before. Conversations it didn’t start are never touched.`, buttons: ['Not now', 'Force them to stop'], defaultId: 0, cancelId: 0 });
  if (choice.response !== 1) return;
  try {
    const done = await serviceCall<PauseForceResult>('POST', '/api/pause/force', { confirm: can.map((w) => w.id), via: 'tray' }, await approvalHeaders());
    pauseState = done.status;
    if (done.refused.length) await dialog.showMessageBox({ type: 'info', message: `${done.ended.length} stopped, ${done.refused.length} refused.`, detail: listed(done.refused.map((r) => `${r.title}: ${r.why}`)), buttons: ['OK'] });
  } catch (err) { dialog.showErrorBox('Pause everything', (err as Error).message); }
  await refreshPause();
  menus();
}
/** The Pause everything submenu, the same in the tray and in the app menu. Empty while the service's answer is unknown. */
function pauseMenu(): MenuItemConstructorOptions[] {
  const p = pauseState;
  if (!p) return [];
  const paused = p.level !== 'off';
  return [{
    label: paused ? pauseSummary(p) : 'Pause everything',
    submenu: [
      { label: paused ? `${PAUSE_LEVEL_LABEL[p.level]}${p.by ? `, set by ${p.by}` : ''}` : 'Not paused', enabled: false },
      { type: 'separator' },
      ...(['hold', 'drain', 'cancel'] as const).map((l): MenuItemConstructorOptions => ({ label: PAUSE_LEVEL_ACTION[l], type: 'checkbox', checked: p.level === l, click: () => void setPause(l) })),
      { label: 'Force…', enabled: p.level === 'cancel' || p.level === 'force', click: () => void forcePause() },
      { type: 'separator' },
      { label: PAUSE_LEVEL_ACTION.off, enabled: paused, click: () => void setPause('off') },
    ],
  }];
}

/**
 * Windows notifications (2026-10-27; docs/NOTIFICATIONS.md). Every few seconds this collects what the service decided
 * deserves one and shows it as a Windows toast: reminders and tests always, the rest only while no Agentic OS window is
 * in front unless the owner chose that too. Each is then reported handled. A click brings the window forward and asks the
 * page to open what it is about; nothing is answered, sent or started from here. Where Electron reports that this
 * system cannot show notifications, nothing is collected and they expire in the service; Windows' own per-app switch,
 * Do not disturb and Focus are not visible from here, so a toast they hold back still counts as shown.
 */
const toasts = new Map<string, Notification>();
const handledNotices = new Set<string>();
let collecting = false;
let presenterSupported: boolean | undefined;
let triedToastUpgrade = false;
function toastInstall() {
  return {
    requireClsid: triedToastUpgrade,
    packaged: app.isPackaged, isolated: isolatedToasts,
    exe: process.execPath, appData: path.dirname(startup.userData), modelId: shellAppUserModelId({ bundleAppId: bundle?.appId, channel: installChannel }), clsid: toastId,
    exists: fs.existsSync, read: (file: string) => shell.readShortcutLink(file),
  };
}
function notificationProblem(): string | null {
  const link = process.platform === 'win32' && windowsToastProblem(toastInstall());
  return link || (presenterSupported === false ? 'Desktop notifications are unavailable on this PC.' : null);
}
function notificationsAvailable(): boolean {
  if (process.platform === 'win32' && !prepareWindowsToasts({
    ...toastInstall(),
    update: (file, target, toastActivatorClsid) => {
      triedToastUpgrade = true; // Never retry a failed write every four seconds.
      return shell.writeShortcutLink(file, 'update', { target, toastActivatorClsid });
    },
  })) return false;
  return presenterSupported ??= Notification.isSupported();
}
async function collectNotifications(): Promise<void> {
  if (collecting || quitting || finished || !ready || modulesOff.has('notifications')) return;
  if (!notificationsAvailable()) return;
  collecting = true;
  try {
    const got = parseCollected(await serviceCall('GET', '/api/notifications/pending'));
    if (!got?.items.length || notificationProblem()) return;
    const inFront = !!BrowserWindow.getFocusedWindow();
    for (const n of got.items) {
      // shown once, even when reporting it handled has to be tried again
      if (handledNotices.has(n.id)) continue;
      handledNotices.add(n.id);
      if (!showNow(n, inFront, got.whenFocused)) continue;
      const toast = new Notification({ title: n.title, body: n.body, icon });
      toast.on('click', () => {
        show();
        if (window && !window.isDestroyed()) window.webContents.send('aos:notifications:open', n.target);
      });
      toasts.set(n.id, toast);
      toast.show();
    }
    // a toast object is kept so its click still arrives here; Windows keeps older ones in its own list
    for (const id of [...toasts.keys()].slice(0, Math.max(0, toasts.size - 20))) toasts.delete(id);
    for (const id of [...handledNotices].slice(0, Math.max(0, handledNotices.size - 200))) handledNotices.delete(id);
    await serviceCall('POST', '/api/notifications/handled', { ids: got.items.map((n) => n.id) });
  } catch (err) { offAnswer(err, 'notifications'); /* otherwise the service may be busy, stopping or from before notifications: the next round asks again */ }
  finally { collecting = false; }
}

let choosingRecovery = false;
async function backupsAndRestore(): Promise<void> {
  if (!ready || !recoveryDir || attached || choosingRecovery || quitting) return;
  choosingRecovery = true;
  try {
    if (!await requestBackupReview(await recoveryModule(), recoveryDir, opts => dialog.showMessageBox(opts)) || quitting) return;
    settings.reviewBackups = true;
    saveSettings();
    preserveHosts.clear();
    app.quit();
  } catch (err) { dialog.showErrorBox('Couldn’t open database recovery', (err as Error).message); }
  finally { choosingRecovery = false; }
}

function menus(): void {
  const status = attached ? 'Using a service that was already running (keeps running after Quit)' : 'Service started by this app (stops on Quit)';
  const door = remote ? (remote.enabled ? (remote.listening ? 'On' : 'On, not reachable yet') : 'Off') : undefined;
  const remoteItem: MenuItemConstructorOptions[] = door ? [{ label: `Remote access: ${door}`, type: 'checkbox', checked: !!remote?.enabled, click: (item) => void setRemote(item.checked) }] : [];
  const pauseItems = pauseMenu();
  const backupItems: MenuItemConstructorOptions[] = recoveryDir && !attached ? [{ label: 'Backups and restore…', click: () => void backupsAndRestore() }] : [];
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: appDisplayName, submenu: [
      { label: 'Open', click: show },
      { label: status, enabled: false },
      ...(pauseItems.length ? [{ type: 'separator' as const }, ...pauseItems] : []),
      { type: 'separator' },
      ...(developer ? [{ label: 'Choose repository…', click: () => void chooseRepository() }] : []),
      ...(installedRoot && settings.installedRepoPath ? [{ label: 'Use installed service on next start', click: () => {
        delete settings.installedRepoPath;
        saveSettings();
        menus();
      } }] : []),
      { label: 'Start at login', type: 'checkbox', checked: settings.startAtLogin === true, enabled: app.isPackaged && !profile, click: (item) => {
        // on: the item with its argument (an older one without it goes); off: both
        if (item.checked) {
          app.setLoginItemSettings({ openAtLogin: false, path: process.execPath, args: [] });
          app.setLoginItemSettings({ openAtLogin: true, path: process.execPath, args: [AT_LOGIN_ARG] });
        } else for (const o of LOGIN_ITEMS) app.setLoginItemSettings({ openAtLogin: false, ...o });
        settings.startAtLogin = loginItemOn();
        item.checked = settings.startAtLogin;
        saveSettings();
      } },
      // 2026-11-03: the window comes up without taking the keyboard from what the owner is doing (always so at login)
      { label: 'Start quietly', type: 'checkbox', checked: settings.startQuietly === true, click: (item) => {
        if (item.checked) settings.startQuietly = true;
        else delete settings.startQuietly;
        try { saveSettings(); } catch (err) { dialog.showErrorBox('Not saved', (err as Error).message); }
      } },
      closeBehaviorSubmenu(),
      ...backupItems,
      { label: 'Desktop status…', click: () => void dialog.showMessageBox({ type: 'info', message: status, detail: `${repo}\n${origin}\n${closeBehaviorSummary(settings.closeBehavior)}\nNode ${process.versions.node}; Electron ${process.versions.electron}` }) },
      { type: 'separator' },
      { label: 'Quit', accelerator: 'Ctrl+Q', click: () => { preserveHosts.clear(); app.quit(); } },
    ] },
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'togglefullscreen' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'toggleDevTools' }] },
  ]));
  if (tray && !tray.isDestroyed()) {
    tray.setToolTip(`${appDisplayName} — ${attached ? 'using a service that was already running' : 'running'}${door ? ` · remote access ${door.toLowerCase()}` : ''}${pauseState && pauseState.level !== 'off' ? ` · ${pauseSummary(pauseState).toLowerCase()}` : ''}`);
    tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Open', click: show }, { label: status, enabled: false }, ...pauseItems, ...remoteItem, closeBehaviorSubmenu(), ...backupItems, { type: 'separator' }, { label: 'Quit', click: () => { preserveHosts.clear(); app.quit(); } }]));
  }
}

/** Only the app's own page, in the main window's top frame, may use the bridge. */
function fromApp(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame;
  return !!window && !window.isDestroyed() && event.sender === window.webContents && !!frame && frame === event.sender.mainFrame && urlAction(frame.url, origin) === 'internal';
}

/**
 * Opening outside Agentic OS (2026-10-22): Show in Explorer, Open with default app and Open in an app the owner added. Only the
 * app's page in this window asks (fromApp); the service resolves the target with the Explorer's scoping (the page's origin
 * and this start's approval token, never through the remote door), this process checks it again (checkTarget, openRefusal)
 * and acts with Electron's shell or a direct spawn (the path as one argument, never a shell string), then records the
 * outcome in the service's event log.
 */
type OpenPurpose = 'reveal' | 'open' | 'launch';
interface Target { abs: string; rootPath: string; kind: 'file' | 'dir'; rel: string; root: string }
type OpenResult = { ok: true } | { ok: false; reason: string; cancelled?: boolean };
const str = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : undefined);
async function approvalHeaders(): Promise<Record<string, string>> {
  const { token } = await serviceCall<{ token: string }>('GET', '/api/page/approval');
  return { 'x-agentic-os-approval': token };
}
async function recordOpen(entry: { purpose: OpenPurpose; root: string; path: string; app?: LauncherApp; outcome: 'done' | 'refused' | 'cancelled' | 'failed'; detail?: string }): Promise<void> {
  try { await serviceCall('POST', '/api/desktop/record', { purpose: entry.purpose, root: entry.root, path: entry.path, ...(entry.app ? { app: { name: entry.app.name, exe: entry.app.exe } } : {}), outcome: entry.outcome, ...(entry.detail ? { detail: entry.detail.slice(0, 300) } : {}) }, await approvalHeaders()); }
  catch { /* the log is a record, not a gate: what happened already happened */ }
}
async function openOutside(purpose: OpenPurpose, rootArg: unknown, relArg: unknown, app?: LauncherApp): Promise<OpenResult> {
  const root = str(rootArg, 200), rel = str(relArg, 1024);
  if (root === undefined || rel === undefined) return { ok: false, reason: 'Invalid request.' };
  let t: Target;
  try { t = await serviceCall<Target>('POST', '/api/desktop/target', { root, path: rel, purpose }, await approvalHeaders()); }
  catch (err) { await recordOpen({ purpose, root, path: rel, ...(app ? { app } : {}), outcome: 'refused', detail: (err as Error).message }); return { ok: false, reason: (err as Error).message }; }
  try {
    const real = checkTarget(t, purpose === 'open' ? 'file' : 'either');
    if (purpose === 'reveal') shell.showItemInFolder(real);
    else if (purpose === 'open') {
      const why = openRefusal(real);
      if (why) { await recordOpen({ purpose, root, path: t.rel, outcome: 'refused', detail: why }); return { ok: false, reason: why }; }
      const failure = await shell.openPath(real);
      if (failure) throw new Error(failure);
    } else {
      const exe = validateAppExe(app!.exe);
      if (!app!.confirmedAt) {
        const choice = await dialog.showMessageBox(window!, { type: 'question', message: `Open ${app!.name}?`, detail: `${exe}\n\nwith\n${real}\n\nThis is the first time Lattice Aspect opens ${app!.name}. It runs as you. You won’t be asked again for this app.`, buttons: ['Cancel', `Open ${app!.name}`], defaultId: 0, cancelId: 0 });
        if (choice.response !== 1) { await recordOpen({ purpose, root, path: t.rel, app: app!, outcome: 'cancelled' }); return { ok: false, reason: 'Cancelled.', cancelled: true }; }
        const stored = settings.apps?.find((a) => a.id === app!.id);
        if (stored) { stored.confirmedAt = new Date().toISOString(); saveSettings(); }
      }
      await new Promise<void>((resolve, reject) => {
        // the app starts as from Explorer: the owner’s environment without this app's own Electron, Node or Agentic OS settings
        const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ELECTRON_|AGENTIC_OS_|AOS_|LATTICE_INSTALL_CHANNEL|LATTICE_NATIVE_)|^NODE_OPTIONS$/i.test(k)));
        const child = spawn(exe, [real], { cwd: t.kind === 'dir' ? real : path.dirname(real), env, detached: true, stdio: 'ignore', shell: false, windowsHide: false });
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(); });
      });
    }
    await recordOpen({ purpose, root, path: t.rel, ...(app ? { app } : {}), outcome: 'done' });
    return { ok: true };
  } catch (err) {
    await recordOpen({ purpose, root, path: t.rel, ...(app ? { app } : {}), outcome: 'failed', detail: (err as Error).message });
    return { ok: false, reason: (err as Error).message };
  }
}
/** Windows' own folder dialog for the page (a starter project's Browse): the folder chosen, or that none was. */
async function chooseFolder(): Promise<{ path: string } | { canceled: true }> {
  const result = await dialog.showOpenDialog(window!, { title: 'Choose a folder for the project', properties: ['openDirectory', 'createDirectory'] });
  return result.canceled || !result.filePaths[0] ? { canceled: true } : { path: result.filePaths[0] };
}
const appsView = () => (settings.apps ?? []).map((a) => ({ id: a.id, name: a.name, exe: a.exe, confirmed: !!a.confirmedAt }));
async function addApp(): Promise<ReturnType<typeof appsView> | { error: string }> {
  if ((settings.apps ?? []).length >= MAX_LAUNCHER_APPS) return { error: `At most ${MAX_LAUNCHER_APPS} apps.` };
  const result = await dialog.showOpenDialog(window!, { title: 'Add an app to open your projects and files with', properties: ['openFile'], filters: [{ name: 'Programs', extensions: ['exe'] }] });
  if (result.canceled || !result.filePaths[0]) return appsView();
  try {
    const exe = validateAppExe(result.filePaths[0]);
    if ((settings.apps ?? []).some((a) => a.exe.toLowerCase() === exe.toLowerCase())) return { error: 'That app is already in the list.' };
    settings.apps = [...(settings.apps ?? []), { id: `app_${randomBytes(6).toString('hex')}`, name: path.basename(exe, path.extname(exe)).slice(0, 80), exe }];
    saveSettings();
    return appsView();
  } catch (err) { return { error: (err as Error).message }; }
}

const isBox = (b: unknown): b is Box => !!b && typeof b === 'object' && ['x', 'y', 'width', 'height'].every((k) => typeof (b as Record<string, unknown>)[k] === 'number' && Number.isFinite((b as Record<string, number>)[k]));

function bridge(): void {
  ipcMain.on('aos:app:quit-listening', (event, listening: unknown) => {
    if (fromApp(event) && typeof listening === 'boolean') quitFrame = listening ? event.senderFrame : null;
  });
  ipcMain.on('aos:window', (event, op: unknown, arg: unknown) => {
    if (!fromApp(event) || !window) return;
    const w = window;
    if (op === 'minimize') w.minimize();
    else if (op === 'toggleMaximize') {
      if (w.isMaximized()) w.unmaximize();
      else w.maximize();
    } else if (op === 'close') w.close();
    else if (op === 'appMenu') {
      const a = (arg ?? {}) as { x?: unknown; y?: unknown };
      const z = w.webContents.getZoomFactor() || 1;
      const x = Number(a.x);
      const y = Number(a.y);
      Menu.getApplicationMenu()?.popup({ window: w, ...(Number.isFinite(x) && Number.isFinite(y) ? { x: Math.round(x * z), y: Math.round(y * z) } : {}) });
    } else if (op === 'setZoom') {
      const z = Number((arg as { z?: unknown } | undefined)?.z);
      if (!Number.isFinite(z) || z < 0.5 || z > 3) return;
      w.webContents.setZoomFactor(z);
      // the caption buttons stay as tall as the zoomed top bar (in the theme's colours, when the page has given them)
      overlayZoom = z;
      w.setTitleBarOverlay(titleBarOverlay());
    } else if (op === 'setAppearance') {
      // the page's theme for its own window's frame: fromApp means the sender is the main window's page, so this window
      // and no other; three checked opaque colours or nothing at all, and nothing process-wide is changed
      const a = parseAppearance(arg);
      if (!a) return;
      appearance = a;
      w.setBackgroundColor(a.background);
      w.setTitleBarOverlay(titleBarOverlay());
    }
  });
  ipcMain.handle('aos:notifications:problem', event => fromApp(event) ? notificationProblem() : null);
  ipcMain.handle('aos:window:state', (event) => (fromApp(event) && window ? windowState() : null));
  // join links (S1): the page says when it listens, so a link that arrived before it loaded waits for it
  ipcMain.handle('aos:join:status', (event) => fromApp(event) && installChannel === 'v2' ? (registerLinks ? joinHandlerState(protocolOwner) : 'off') : null);
  ipcMain.on(JOIN_SUBSCRIBE, (event) => { if (fromApp(event)) joinLinks.subscribe(); });
  ipcMain.on(JOIN_UNSUBSCRIBE, (event) => { if (fromApp(event)) joinLinks.unsubscribe(); });
  // the stamp this shell was built with (Issues and Releases A2), read once at its start; only its own page asks
  ipcMain.handle('aos:shell:build', (event) => (fromApp(event) ? shellBuild : null));
  // the shared call's screen and window sharing (Shared projects 6A, desktop/capture.ts): the sources by their own names,
  // and the one the person picked, kept for this page alone until its getDisplayMedia takes it (once)
  ipcMain.handle('aos:capture:sources', async (event) => {
    if (!fromApp(event)) return null;
    try { return listSources(await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false })); }
    catch { return []; }
  });
  ipcMain.handle('aos:capture:choose', (event, id: unknown) => (fromApp(event) ? captureChoices.choose(event.sender.id, id, Date.now()) : false));
  ipcMain.handle('aos:displays:clamp', (event, boxes: unknown) => {
    if (!fromApp(event) || !Array.isArray(boxes) || boxes.length > 32) return null;
    const primary = screen.getPrimaryDisplay();
    const areas = [primary, ...screen.getAllDisplays().filter((d) => d.id !== primary.id)].map((d) => d.workArea);
    return boxes.map((b) => (isBox(b) ? clampBox(b, areas) : null));
  });
  ipcMain.handle('aos:windows:geometry', (event) => (fromApp(event) ? appWindows().map(([n, w]) => geometryOf(n, w)) : null));
  ipcMain.handle('aos:windows:displays', (event) => (fromApp(event) ? displayList() : null));
  // a popout or workspace window reopened from a saved layout goes back to its monitor (or, when that one is gone, onto
  // one that is); since 2026-11-03 a window preset also puts the main window back in its place
  ipcMain.on('aos:windows:place', (event, name: unknown, placement: unknown) => {
    if (!fromApp(event) || typeof name !== 'string') return;
    const w = name === 'main' ? window : popouts.get(name);
    const p = parsePlacement(placement);
    if (!w || w.isDestroyed() || !p) return;
    placeWindow(w, p);
    sendGeometry();
  });
  const refused = () => {
    throw new Error('Refused: only the Lattice Aspect page may use this.');
  };
  ipcMain.handle('aos:browser:create', (event, id: unknown, opts: unknown) => (fromApp(event) ? browsers.create(id, opts && typeof opts === 'object' ? (opts as { url?: unknown }) : {}) : refused()));
  ipcMain.handle('aos:browser:navigate', (event, id: unknown, url: unknown) => (fromApp(event) ? browsers.navigate(id, url) : refused()));
  ipcMain.handle('aos:browser:command', (event, id: unknown, cmd: unknown) => (fromApp(event) ? browsers.command(id, cmd) : refused()));
  ipcMain.handle('aos:browser:snapshot', (event, id: unknown) => (fromApp(event) ? browsers.snapshot(id) : null));
  ipcMain.on('aos:browser:place', (event, id: unknown, where: unknown) => {
    if (fromApp(event)) browsers.place(id, where);
  });
  ipcMain.on('aos:browser:destroy', (event, id: unknown) => {
    if (fromApp(event)) browsers.destroy(id);
  });
  // shared project previews (package P3): the page names the project, the preview and the tunnel address its service gave
  ipcMain.handle('aos:preview:open', (event, target: unknown) => (fromApp(event) ? previews.open(target) : refused()));
  ipcMain.handle('aos:preview:command', (event, target: unknown, cmd: unknown) => (fromApp(event) ? previews.command(target, cmd) : refused()));
  ipcMain.handle('aos:preview:snapshot', (event, target: unknown) => (fromApp(event) ? previews.snapshot(target) : null));
  ipcMain.on('aos:preview:place', (event, target: unknown, where: unknown) => {
    if (fromApp(event)) previews.place(target, where);
  });
  ipcMain.on('aos:preview:close', (event, target: unknown) => {
    if (fromApp(event)) previews.close(target);
  });
  // opening outside Agentic OS (2026-10-22): this window's page only, and the preload sends only on a click
  ipcMain.handle('aos:files:reveal', (event, root: unknown, rel: unknown) => (fromApp(event) ? openOutside('reveal', root, rel) : refused()));
  ipcMain.handle('aos:files:open', (event, root: unknown, rel: unknown) => (fromApp(event) ? openOutside('open', root, rel) : refused()));
  // a starter project's Browse (2026-11-10): Windows' own folder dialog; the page gets the path chosen and nothing is opened
  // Only the packaged, pinned vendor installer can be opened. The page supplies no filename, URL or arguments.
  const gitSetup = path.join(appRoot, 'installers', gitInstaller.file);
  ipcMain.handle('aos:git:included', event => fromApp(event) && !!bundle && fs.existsSync(gitSetup));
  ipcMain.handle('aos:git:can-choose', event => fromApp(event) && typeof owned?.usePickedGit === 'function');
  ipcMain.handle('aos:git:choose', async event => {
    if (!fromApp(event) || !window || !owned?.usePickedGit) return refused();
    const picked = await dialog.showOpenDialog(window, { title: 'Choose Git for Windows', properties: ['openFile'], filters: [{ name: 'Git executable', extensions: ['exe'] }] });
    const file = picked.filePaths[0];
    if (picked.canceled || !file) return { canceled: true };
    if (path.basename(file).toLowerCase() !== 'git.exe') return { ok: false, reason: 'Choose git.exe in your Git for Windows installation.' };
    const decision = await dialog.showMessageBox(window, { type: 'question', message: 'Use this program for Git?', detail: file + '\n\nLattice Aspect will run this program whenever it uses Git, including in the guide’s private work folder.', buttons: ['Cancel', 'Use this Git'], cancelId: 0, defaultId: 0 });
    if (decision.response !== 1) return { canceled: true };
    try { owned.usePickedGit(file); return { ok: true }; }
    catch { return { ok: false, reason: 'That Git couldn’t be saved. Choose Git installed on this PC and try again.' }; }
  });
  ipcMain.handle('aos:git:install', async event => {
    if (!fromApp(event) || !bundle) return refused();
    try {
      const info = await fs.promises.stat(gitSetup);
      if (!info.isFile() || info.size !== gitInstaller.bytes) return { ok: false, reason: 'The bundled Git installer could not be verified.' };
      const hash = createHash('sha256');
      for await (const chunk of fs.createReadStream(gitSetup)) hash.update(chunk);
      if (hash.digest('hex') !== gitInstaller.sha256) return { ok: false, reason: 'The bundled Git installer has changed.' };
      const error = await shell.openPath(gitSetup);
      return error ? { ok: false, reason: 'Windows could not open the Git installer.' } : { ok: true };
    } catch { return { ok: false, reason: 'The bundled Git installer is unavailable.' }; }
  });
  ipcMain.handle('aos:files:choose-folder', (event) => (fromApp(event) ? chooseFolder() : refused()));
  ipcMain.handle('aos:apps:list', (event) => (fromApp(event) ? appsView() : refused()));
  ipcMain.handle('aos:apps:add', (event) => (fromApp(event) ? addApp() : refused()));
  ipcMain.handle('aos:apps:remove', (event, id: unknown) => {
    if (!fromApp(event)) return refused();
    settings.apps = (settings.apps ?? []).filter((a) => a.id !== id);
    if (!settings.apps.length) delete settings.apps;
    saveSettings();
    return appsView();
  });
  ipcMain.handle('aos:apps:rename', (event, id: unknown, name: unknown) => {
    if (!fromApp(event)) return refused();
    const a = settings.apps?.find((x) => x.id === id), n = typeof name === 'string' ? name.trim() : '';
    if (a && n && n.length <= 80) { a.name = n; saveSettings(); }
    return appsView();
  });
  ipcMain.handle('aos:apps:launch', (event, id: unknown, root: unknown, rel: unknown) => {
    if (!fromApp(event)) return refused();
    const a = settings.apps?.find((x) => x.id === id);
    return a ? openOutside('launch', root, rel, a) : { ok: false, reason: 'That app is no longer in the list.' };
  });
}

/** A panel in its own window: only the app's blank popout page, which the main page fills; it never navigates. */
function adoptPopout(child: BrowserWindow, frameName: string, url: string): void {
  if (!popoutAllowed(url, frameName, origin) || !childAllowed(frameName, popouts.keys())) {
    child.destroy();
    return;
  }
  popouts.set(frameName, child);
  child.on('show', sendWindowState); child.on('hide', sendWindowState); child.on('minimize', sendWindowState); child.on('restore', sendWindowState);
  child.on('focus', sendWindowState); child.on('blur', sendWindowState);
  sendWindowState();
  watchGeometry(child, false);
  sendGeometry();
  child.setMenuBarVisibility(false);
  const wc = child.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (event, next) => {
    if (!popoutAllowed(next, frameName, origin)) event.preventDefault();
  });
  wc.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame) event.preventDefault();
  });
  wc.on('will-attach-webview', (event) => event.preventDefault());
  child.on('close', () => { browsers.windowClosing(child); previews.windowClosing(child); });
  child.on('closed', () => {
    if (popouts.get(frameName) === child) popouts.delete(frameName);
    sendWindowState();
    sendGeometry();
  });
}

/** The main page reloaded or stopped: the windows and pages it owned go with it (it reopens popouts from the layout). */
function dropChildren(): void {
  for (const p of [...popouts.values()]) if (!p.isDestroyed()) p.destroy();
  popouts.clear();
  browsers.destroyAll();
  previews.closeAll();
}

async function openExternal(url: string): Promise<void> {
  if (urlAction(url, origin) !== 'external') return;
  // Hermes has no integration-defined read-only route in this repo. Show its exact destination before OS handoff.
  if (new URL(url).protocol === 'hermes:') {
    const choice = await dialog.showMessageBox({ type: 'question', message: 'Open this link in Hermes?', detail: url, buttons: ['Cancel', 'Open Hermes'], defaultId: 0, cancelId: 0 });
    if (choice.response !== 1) return;
  }
  try { await shell.openExternal(url); }
  catch (err) { await dialog.showMessageBox({ type: 'error', message: 'Windows could not open this link.', detail: (err as Error).message }); }
}

async function launch(): Promise<void> {
  try {
    if (installChannel === 'v2') {
      // Side-by-side v2 isolation (WP-2.5 I13): stamp channel unconditionally and seal every default before loading config.
      process.env[INSTALL_CHANNEL_ENV] = 'v2';
      for (const [key, value] of Object.entries(v2ChannelEnvDefaults(process.env))) {
        if (key === INSTALL_CHANNEL_ENV || key === 'AGENTIC_OS_MODULES_OFF' || !process.env[key]?.trim()) process.env[key] = value;
      }
      // One-launch opt-in switches (`--provider-broker`, `--runtime-host`, `--worktree-pool`, `--rooms-compare`, `--agent-registry-read`, `--voice-swarm`) apply only on v2; opt-outs below still take precedence.
      for (const envKey of hostOptIns) process.env[envKey] = 'on';
    }
    for (const envKey of hostOptOuts) process.env[envKey] = 'off';
    if (fs.existsSync(settingsFile)) settings = parseSettings(JSON.parse(fs.readFileSync(settingsFile, 'utf8')));
    if (app.isPackaged && !profile) settings.startAtLogin = loginItemOn();
    // the folder named, else the shell's own checkout, else (v1 only) the one older shells used (policy.ts, fallbackRepo)
    installedRoot = installChannel === 'v2' && app.isPackaged ? installedRuntimeRoot(appRoot, shellBuild.stamp) : undefined;
    const named = resolveDesktopRepoCandidate({ installChannel, bundle: !!bundle, appRoot, installedRoot, installedRepoPath: settings.installedRepoPath, cliRepo: flag('--repo'), envRepo: process.env.AGENTIC_OS_REPO, savedRepoPath: settings.repoPath });
    const fallback = named ? undefined : (installChannel === 'v2' ? fallbackRepo(appRoot, undefined, null) : fallbackRepo(appRoot));
    if (!named && !fallback) throw new Error(installChannel === 'v2' ? 'No Lattice Aspect repository is chosen yet. Pass --repo or set AGENTIC_OS_REPO to the v2 worktree.' : 'No Lattice Aspect repository is chosen yet. Choose the folder that holds its build.');
    try { repo = validateRepo(named ?? fallback!.dir); }
    catch (err) {
      // the installed release's own files: the reason names build files, which only the start log needs
      if (developer || named !== (installedRoot ?? appRoot)) throw err;
      startLog.error('the installed files', err);
      throw new Error('Part of this copy of Lattice Aspect is missing. Reinstall Lattice Aspect.', { cause: err });
    }
    startLog.write('start', () => `Lattice Aspect ${app.getVersion()} build ${shellBuild.stamp ?? 'unknown'}, ${installChannel}, Windows ${os.release()} ${process.arch}, from ${repo}`);
    // an installed build keeps its data with the app's settings, so updates and reinstalls never touch it
    const data = flag('--data') ?? process.env.AGENTIC_OS_DATA ?? process.env.AGENTIC_OS_DATA_DIR ?? (bundle ? path.join(app.getPath('userData'), 'data') : (installChannel === 'v2' ? v2ChannelPaths(process.env).data : undefined));
    // an installed build for someone else uses its own port, so it also starts beside the owner's app on 4871
    const port = flag('--port') ?? process.env.AGENTIC_OS_PORT ?? (bundle ? '4881' : (installChannel === 'v2' ? String(V2_SERVICE_PORT) : undefined));
    const devClientPort = Number(process.env.AGENTIC_OS_CLIENT_DEV_PORT) || (installChannel === 'v2' ? V2_CLIENT_DEV_PORT : 4870);
    // WP-2.5 I8 & I9: verify effective v2 repo, data, port, and profile on resolved real paths BEFORE importing server code or opening data.
    if (installChannel === 'v2') {
      assertV2RuntimeIsolation({
        channel: 'v2',
        repoDir: repo,
        v1RepoDirs: [LEGACY_REPO],
        dataDir: data ? path.resolve(data) : undefined,
        port: port ? servicePort(port) : V2_SERVICE_PORT,
        clientDevPort: devClientPort,
        profileDir: app.getPath('userData'),
        env: process.env,
      });
    }
    // an installed shell that found its repository only in the older shells' folder saves it, so it no longer depends on it
    if (installChannel !== 'v2' && fallback?.legacy && app.isPackaged && !profile) { settings.repoPath = repo; saveSettings(); }
    // An installed v2 shell persists its validated worktree on first start (from channel.json defaultRepo or --repo)
    // so Start-menu launches with no arguments know their repository without prompting, while never saving a refused v1 checkout.
    if (!installedRoot && shouldPersistV2RepoPath({ installChannel, isPackaged: app.isPackaged, profile, bundle: !!bundle, savedRepoPath: settings.repoPath })) { settings.repoPath = repo; saveSettings(); }
    // Load config from the repo before importing the service; no workspace is opened by loadConfig.
    const configModule = await import(pathToFileURL(path.join(repo, 'dist/server/server/config.js')).href);
    // the first start makes a new data folder its owner's alone (config.ts ownerOnlyData; security review 6.3, M3); an older build ignores it
    const config = configModule.loadConfig({ repoRoot: repo, ...(installedRoot && path.resolve(repo) === path.resolve(installedRoot) ? { releaseInstall: true } : {}), ...(data ? { dataDir: path.resolve(data) } : {}), ...(port ? { port: servicePort(port) } : {}) }, { ownerOnlyData: true });
    const found = await existingService(servicePort(config.port), config.dataDir);
    if (devRun && !found) throw new Error('Start npm run dev first. app:dev attaches to its service; it never starts a second service.');
    if (found) { origin = found; attached = true; }
    if (!found && fs.existsSync(path.join(repo, 'dist/server/server/db/lattice-recovery.js'))) {
      recoveryDir = config.dataDir as string;
      let reviewed = false;
      if (fs.existsSync(path.join(recoveryDir, 'lattice', 'restore.pending'))) {
        const outcome = await reviewInterruptedRestore(await recoveryModule(), recoveryDir, opts => dialog.showMessageBox(opts));
        if (outcome === 'quit') { app.quit(); return; }
        reviewed = outcome === 'reviewed';
      }
      if (settings.reviewBackups || hasSwitch(args, '--review-backups')) {
        if (settings.reviewBackups) { delete settings.reviewBackups; saveSettings(); }
        if (!reviewed) await reviewBackups(await recoveryModule(), recoveryDir, opts => dialog.showMessageBox(opts));
      }
    }
    // Create and show the main window and tray icon BEFORE starting the local service so that by the time
    // /api/health answers, the user always has a visible window and a tray icon with Quit (Section 8 Item 1).
    quietLaunch = !launchedByLink && startsQuietly({ settings, argv: process.argv, uptimeSeconds: os.uptime() });
    createMainWindow();
    tray = new Tray(trayIcon());
    // Windows' own light or dark changed (Settings › Personalisation): the tray's mark follows the taskbar it sits on
    if (!nativeThemeListenerBound) {
      nativeThemeListenerBound = true;
      nativeTheme.on('updated', () => { if (tray && !tray.isDestroyed()) tray.setImage(trayIcon()); });
    }
    tray.on('click', show);
    tray.on('double-click', show);
    menus();
    showAtLaunch();
    startLog.write('window', found ? 'the service was already running' : 'starting the service');
    if (!found) {
      if (quitting || finished) return;
      // Confirm node:sqlite in the actual Electron runtime, not just its published version table.
      if (!process.getBuiltinModule('node:sqlite')) throw new Error('This Electron runtime does not provide node:sqlite.');
      const { startServer } = await import(pathToFileURL(path.join(repo, 'dist/server/server/start.js')).href);
      if (quitting || finished) return;
      try {
        const startPromise: Promise<OwnedService & { url: string }> = startServer({ config, ...(installChannel === 'v2' ? { onPrepareRestartDetach: () => preserveHosts.arm() } : {}), onError: (error: Error) => {
          preserveHosts.clear();
          startLog.error(ready ? 'the service stopped' : 'the service did not start', error);
          if (!ready) {
            void visibility.failStartup(error);
            return;
          }
          dialog.showErrorBox(`${appDisplayName} service stopped`, error.message);
          app.quit();
        } });
        startingService = startPromise.catch(() => undefined);
        const service = await startPromise;
        startingService = undefined;
        if (quitting || finished) {
          if (!owned) owned = service;
          if (finished) await service.stop().catch(() => undefined);
          return;
        }
        owned = service;
        origin = service.url;
      } catch (err) {
        startingService = undefined;
        if (quitting || finished) return;
        // A CLI may have won the race between the health check and taking the data lock.
        const raced = await existingService(config.port, config.dataDir);
        if (!raced) throw err;
        origin = raced;
        attached = true;
        if (window && !window.isDestroyed()) window.setTitle(windowTitle(attached, installChannel));
        menus();
      }
    }
    // the cookie's name goes by the service's own port, which the --dev page reaches through Vite
    const ownPort = Number(new URL(origin).port) || config.port;
    const pageCookie = pageCookieName(ownPort);
    const shellCookie = desktopCookieName(ownPort);
    if (devRun) origin = `http://127.0.0.1:${devClientPort}`;
    servicePortNumber = Number(new URL(origin).port) || config.port;
    bridge();
    if (bundle && installChannel !== 'v2' && app.isPackaged && !devRun) void startUpdates(bundle, () => window).catch((err: Error) => console.warn(`[updates] ${err.message}`));
    const ses = session.defaultSession;
    // clipboard writes, and the microphone (audio only) for voice calls from the app's own page (policy.ts)
    ses.setPermissionRequestHandler((contents, permission, callback, details) => callback(permissionAllowed(permission, contents?.getURL(), origin, { mainFrame: details.isMainFrame === true, ...('mediaTypes' in details ? { mediaTypes: details.mediaTypes ?? [] } : {}) })));
    ses.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => permissionAllowed(permission, contents?.getURL(), origin, { requestingOrigin, ...(details?.mediaType ? { mediaType: details.mediaType } : {}) }));
    // getDisplayMedia from the app's own page in the main window grants exactly the source the person picked in the
    // call's picker, once, looked up again by its id; anything else (no pick, a stale one, another frame) gets nothing
    ses.setDisplayMediaRequestHandler((request, callback) => {
      const frame = request.frame;
      const own = !!window && !window.isDestroyed() && !!frame && frame === window.webContents.mainFrame && urlAction(frame.url, origin) === 'internal';
      const pick = own ? captureChoices.take(window!.webContents.id, Date.now()) : null;
      if (!pick || !request.videoRequested) { callback({}); return; }
      desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false })
        .then((sources) => { const source = sources.find((s) => s.id === pick); callback(source ? { video: source } : {}); })
        .catch(() => callback({}));
    });
    ses.on('will-download', (event, item, contents) => {
      if (contents !== window?.webContents || urlAction(item.getURL(), origin) !== 'internal') event.preventDefault();
    });
    // What makes this window's page the app's own page, before it loads (docs/INTEGRATIONS.md, "The page key"): the page's
    // credential for this start of the service, worked out here after the service's proof (desktop/service-link.ts), never
    // the key itself. In this session only: the Browser panel's pages have their own, and popout windows share this one.
    // Not kept after Quit. Beside it, the shell's own cookie, which tells the service this is the PC's own window, not a
    // browser tab (2026-11-06, shared/windows.ts): its arrangements and active workspace are the desktop's.
    const key = readPageKey(config.dataDir);
    if (!key) throw new Error('This data folder has no page key yet, so the window cannot be the app\'s page. Start the service once and open the app again.');
    let warned = false;
    link = new ServiceLink(ownPort, key, !attached, {
      ask: (port, k) => askService(port, k, 5000),
      setCookies: async (value) => {
        for (const name of [pageCookie, shellCookie]) await ses.cookies.set({ url: origin, name, value, httpOnly: true, sameSite: 'strict' });
      },
      dropCookies: async () => {
        await boundAsync(Promise.allSettled([pageCookie, shellCookie].map((name) => ses.cookies.remove(origin, name))), DROP_COOKIES_TIMEOUT_MS);
      },
      warn: (port) => {
        if (warned) return;
        warned = true;
        dialog.showErrorBox('Lattice Aspect: another program is on its port', `The service this window was using stopped, and another program may now be answering on port ${port}. It can’t prove it belongs to this data folder, so Lattice Aspect sends it nothing. When the service is back, the window reconnects. If you didn’t stop the service yourself, quit Lattice Aspect.`);
      },
    });
    await link.open();
    // an attached service is asked every few seconds too, so the window's cookie goes as soon as the service stops and
    // comes back with the next start's credential when it is back
    // (one question at a time: a listener that never answers holds each for its 5 s limit)
    let asking = false;
    if (attached) attachedLinkTimer = setInterval(() => {
      if (asking || quitting || finished || !link) return;
      asking = true;
      void link.credential().catch(() => undefined).finally(() => { asking = false; });
    }, 3000);
    // the remote door's switch, kept current in the tray (it changes from Settings and from a paired device too)
    void refreshRemote();
    remoteTimer = setInterval(() => void refreshRemote(), 15_000);
    // the pause's level and what it holds, kept current in the tray the same way (it changes from the window too)
    void refreshPause();
    pauseTimer = setInterval(() => void refreshPause(), 15_000);
    if (!window || window.isDestroyed()) throw new Error('The main window closed before the page loaded.');
    await raceTimeout(window.loadURL(origin), LOAD_URL_TIMEOUT_MS, 'The app window took too long to load.');
    ready = true;
    startLog.write('ready', attached ? 'using the service already running' : 'its own service');
    visibility.markStarted();
    visibility.flushPendingShow();
    // Windows notifications: collected from the service every few seconds once the page is up
    notificationsTimer = setInterval(() => void collectNotifications(), 4000);
  } catch (err) {
    if (quitting || finished) return;
    const isRepoChoiceError = developer && !owned && (!repo || /repository/i.test(err instanceof Error ? err.message : String(err)));
    startLog.error('could not start', err);
    await visibility.failStartup(err, { allowRepoPrompt: isRepoChoiceError });
  }
}

// A second launch (a join link clicked while the app runs arrives this way) hands its command line to this instance
// and quits without reading it; only the instance holding the lock acts on a link.
if (!app.requestSingleInstanceLock()) app.quit();
else {
  // Windows' handler for join links: the installed app, not a development run unless asked (desktop/join-link.ts). A
  // development run names its entry script, since its executable is Electron itself. If another install takes the
  // scheme later, links open that one and this app is unchanged; "Paste invitation" in the page always works.
  //
  // Why the registration has no `--` (fix pass, 2026-11-22): Electron writes `"exe" "%1"` (a development run adds its
  // script before "%1"). Today two things stop a link that Windows splits into extra arguments (` --dev`, `--inspect`,
  // `--remote-debugging-port=…`) from acting as switches: Electron 44's own start-up check on Windows, which ends the
  // process when a switch follows a URL-like argument before any `--` (reasoned from Electron's source, not run here),
  // and policy.ts switchArgs, which stops this shell reading switches at the first link or `--`. Adding `--` before
  // "%1" (the usual advice) switches Electron's check off. Chromium then stops reading its own switches at that `--`
  // (whether every Node switch Electron passes on, such as --inspect, also stops there was not checked), and switchArgs
  // keeps this shell's switches safe either way. If `--` is ever added, these must hold: it goes immediately before "%1"
  // and nowhere after it; every switch this shell reads still goes through switchArgs (flag(), devRun, startsQuietly),
  // never a scan of process.argv; and Node's inspector switches are shown to stop at `--`, or switched off with the
  // EnableNodeCliInspectArguments fuse.
  if (registerLinks) {
    const register = () => process.defaultApp && process.argv[1] ? app.setAsDefaultProtocolClient(JOIN_SCHEME, process.execPath, [path.resolve(process.argv[1])]) : app.setAsDefaultProtocolClient(JOIN_SCHEME);
    if (installChannel === 'v2') {
      void app.whenReady().then(() => joinHandlerState({ ...protocolOwner, register }));
    } else if (!register()) console.warn('[join-link] Windows did not register the app for join links; Paste invitation still works.');
  }
  launchedByLink = joinLinks.fromArgv(process.argv, 'launch');
  // a plain second launch brings the window forward (including when hidden in tray); one carrying a link uses link limits
  app.on('second-instance', (_event, argv) => {
    if (!joinLinks.fromArgv(argv, 'running')) show();
  });
  app.on('activate', show);
  app.on('window-all-closed', () => undefined);
  app.on('before-quit', (event) => {
    if (finished) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    setTrayQuitting();
    void (async () => {
      try {
        await pageQuitting();
        dropChildren();
        // the service this shell started stops first, and only then does the window give up this start's credential
        // (desktop/service-link.ts release): a stop that fails keeps the window, and its recovery controls, working.
        // Planned same-build v2 service restarts (never cross-build installs/updates) arm `preserveHosts` (60 s TTL) via
        // `POST /api/app/prepare-restart-detach` so hosted terminals and runtime-host turns survive across a same-build
        // restart; cross-build installs/updates (v1 and v2) and explicit manual Quit always call `owned.stop()` and end everything.
        const stop = async () => preserveHosts.stopService(await settlePendingStart());
        await (link ? link.release(stop) : stop());
        finished = true;
        completeQuit();
      } catch (err) {
        if (visibility.isStartupFailed() || !ready || ((!window || window.isDestroyed()) && (!tray || tray.isDestroyed()))) {
          finished = true;
          completeQuit(1);
          return;
        }
        quitting = false;
        if (tray && !tray.isDestroyed()) menus();
        if (ready) show();
        // the app stays open for recovery: the page records its arrangement again
        if (window && !window.isDestroyed()) window.webContents.send('aos:app:quit-cancelled');
        const choice = await dialog.showMessageBox({ type: 'warning', message: 'Some programs haven’t stopped', detail: `${(err as Error).message}\nNo new work can start. Keep the window open to check them in Unfinished programs, look again for whether they’ve stopped, or end the exact program. You can also quit and save the list. The next start keeps their folders locked.`, buttons: ['Keep the window open', 'Quit and save the list'], defaultId: 0, cancelId: 0 });
        if (choice.response === 1) {
          try {
            if (!owned?.quitAndRecordUnresolved) throw new Error('This service can’t safely save the list of unfinished programs.');
            quitting = true; setTrayQuitting(); await owned.quitAndRecordUnresolved(); finished = true; completeQuit();
          } catch (failure) { quitting = false; if (tray && !tray.isDestroyed()) menus(); dialog.showErrorBox('The list of unfinished programs wasn’t saved', `${(failure as Error).message}\nThe app stays open and keeps its data locked. Use Unfinished programs to sort it out.`); }
        }
      }
    })();
  });
  void app.whenReady().then(launch);
}
