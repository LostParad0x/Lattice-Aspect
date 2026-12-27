import path from 'node:path';
import { PRODUCT_NAME } from '../shared/brand.js';
import { V2_APP_ID, V2_PRODUCT_NAME, V2_PROFILE_FOLDER, type InstallChannel } from '../shared/install-channel.js';

/**
 * What the desktop shell is called, and what it is known by (2026-11-21; shared/brand.ts, docs/BRAND.md).
 *
 * The name a person reads became Lattice Aspect. What Windows and Electron know the app by did not move, so the build
 * with the new name opens the same profile, answers a second launch as the same app, raises its notifications under the
 * same identity and installs over the same installation:
 *
 * - Electron derives the profile folder (userData, and with it sessionData, desktop.json, the page's storage and the
 *   single-instance lock) from the app's name. The name changed, so the folder is named outright: where it has been
 *   since the first install.
 * - The app user model id is what Windows files the taskbar button, the notifications and the Start menu shortcut under.
 * - electron-builder.json keeps `appId` (the installer's GUID is derived from it) and names the executable
 *   (`executableName`), so the program is still `Programs\Agentic OS\Agentic OS.exe`, which the install scripts name.
 *
 * Side-by-side v2 (WP-2.5, 2026-12-03) uses its own distinct display name, profile folder, and Windows app user model id
 * so it can run beside v1 without colliding on single-instance locks, Electron storage, or Start menu entries.
 *
 * desktop/identity.test.ts holds every one of these in place.
 */
export const APP_NAME = PRODUCT_NAME;
export const V2_APP_NAME = V2_PRODUCT_NAME;

/** The owner's app. A copy built for someone else carries its own id in bundle.json (desktop/updates.ts). */
export const APP_USER_MODEL_ID = 'local.lattice.agentic-os';
/** Side-by-side v2 app user model id (distinct from v1). */
export const V2_APP_USER_MODEL_ID = V2_APP_ID;

/** The profile folder's name under %APPDATA%: the name the app had when the folder was made. Never the display name. */
export const PROFILE_FOLDER = 'Agentic OS';

/** The same, for a copy built for someone else, which keeps its settings apart from the owner's app on the same PC. */
export const SHARED_PROFILE_FOLDER = 'Agentic OS Shared';

/** Side-by-side v2 profile folder under %APPDATA%, strictly isolated from v1. */
export { V2_PROFILE_FOLDER };

export function shellAppName(channel: InstallChannel = 'v1'): string {
  return channel === 'v2' ? V2_APP_NAME : APP_NAME;
}

export function shellAppUserModelId(opts: { bundleAppId?: string; channel?: InstallChannel } = {}): string {
  if (opts.bundleAppId) return opts.bundleAppId;
  return opts.channel === 'v2' ? V2_APP_USER_MODEL_ID : APP_USER_MODEL_ID;
}

/** Permanent COM identities. An older shared bundle has a separate AppUserModelID too. */
export function toastActivatorId(channel: InstallChannel, shared: boolean): string {
  if (shared) return '{839177a7-7694-4097-81be-a14ea0da4bc4}';
  return channel === 'v2' ? '{f50caa06-6799-45ca-afe7-aea98ce974c1}' : '{0eb40fa6-9b28-4538-a583-679947c6b19f}';
}

// Electron 44 registers COM and can replace <ProductName>.lnk even on Notification.isSupported().
// Only the installed copy that owns that exact shortcut may use the presenter. An explicit test
// profile is never an install. Do not create missing links or adopt another installation's CLSID.
interface ToastInstall {
  /** Once an upgrade has been attempted, require positive proof that the intended identity stuck. */
  requireClsid?: boolean;
  packaged: boolean; isolated: boolean; exe: string; appData: string; modelId: string; clsid: string;
  exists: (file: string) => boolean;
  read: (file: string) => { target: string; appUserModelId?: string; toastActivatorClsid?: string };
}
type UpgradeLink = (file: string, target: string, clsid: string) => boolean;

/** The settings check only reads. Never expose a shortcut target, or ask Electron to register a presenter here. */
export function windowsToastProblem(opts: ToastInstall): string | undefined {
  return checkToastLink(opts);
}

export function prepareWindowsToasts(opts: ToastInstall & { update: UpgradeLink }): boolean {
  return !checkToastLink(opts, opts.update);
}

function checkToastLink(opts: ToastInstall, upgrade?: UpgradeLink): string | undefined {
  if (opts.isolated || !opts.packaged) return 'Windows notifications are off in development and test copies of the app.';
  const win = path.win32;
  const link = win.join(opts.appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', PRODUCT_NAME + '.lnk');
  const repair = 'Run the installer for this copy again to put the Start Menu shortcut back, then reopen Lattice Aspect.';
  try {
    if (!opts.exists(win.join(win.dirname(opts.exe), 'Uninstall ' + PRODUCT_NAME + '.exe'))) return 'Windows notifications only work in an installed copy of Lattice Aspect.';
    const current = opts.read(link);
    if (win.normalize(current.target).toLowerCase() !== win.normalize(opts.exe).toLowerCase() ||
        (current.appUserModelId && current.appUserModelId !== opts.modelId)) {
      return 'Windows notifications are off because the Start Menu shortcut points to another copy. Open that copy, or put back the shortcut for this one.';
    }
    // Electron reuses an existing shortcut CLSID even after setToastActivatorCLSID. Upgrade only our own legacy link.
    if ((opts.requireClsid || current.toastActivatorClsid) && current.toastActivatorClsid?.toLowerCase() !== opts.clsid) {
      if (!opts.requireClsid && upgrade?.(link, current.target, opts.clsid)) return checkToastLink({ ...opts, requireClsid: true });
      if (opts.requireClsid) return 'Windows notifications are off because the app couldn’t check the Start Menu shortcut. ' + repair;
      return 'Windows notifications are off because the Start Menu shortcut is from an older version. ' + repair;
    }
    return undefined;
  } catch {
    return 'Windows notifications are off because the Start Menu shortcut is missing or can’t be read. ' + repair;
  }
}

/**
 * Where this start keeps Electron's storage. `profile` is a test's own folder (--profile), which isolates storage,
 * single-instance identity and preferences from the installed app.
 */
export function profileFolder(appData: string, opts: { profile?: string; shared: boolean; channel?: InstallChannel }): string {
  if (opts.profile) return path.resolve(opts.profile);
  if (opts.channel === 'v2') return path.join(appData, V2_PROFILE_FOLDER);
  return path.join(appData, opts.shared ? SHARED_PROFILE_FOLDER : PROFILE_FOLDER);
}

/**
 * A main window's title: the name, and that the window is attached to a service it did not start. The install scripts
 * find the app's window by this title (scripts/quit-app.ps1), and know the title it had under the earlier name too.
 */
export const windowTitle = (attached: boolean, channel: InstallChannel = 'v1'): string => `${shellAppName(channel)}${attached ? ' — attached to existing service' : ''}`;

/** The tray's icon for the taskbar it sits on: Windows' own light or dark, which is not the app's theme. */
export const trayIconFile = (darkTaskbar: boolean): string => (darkTaskbar ? 'tray-on-dark.ico' : 'tray-on-light.ico');
