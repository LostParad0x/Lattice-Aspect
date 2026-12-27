import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FORMER_PRODUCT_NAME, PRODUCT_NAME } from '../shared/brand';
import { APP_NAME, APP_USER_MODEL_ID, PROFILE_FOLDER, SHARED_PROFILE_FOLDER, V2_APP_NAME, V2_APP_USER_MODEL_ID, V2_PROFILE_FOLDER, prepareWindowsToasts, profileFolder, shellAppName, shellAppUserModelId, toastActivatorId, trayIconFile, windowTitle, windowsToastProblem } from './identity';

/**
 * The name changed on 2026-11-21; what the installed app is known by did not (desktop/identity.ts, docs/BRAND.md). Each
 * check here is one thing that, moved, would open an empty profile, start a second copy of the app, lose the app's
 * notifications or install beside the existing installation instead of over it.
 */
const root = path.resolve(__dirname, '..');
const read = (...p: string[]) => fs.readFileSync(path.join(root, ...p), 'utf8').replace(/\r\n/g, '\n');

describe("the desktop shell's identity under the new name", () => {
  it('pins a different permanent toast identity for each installation before any notification probe', () => {
    expect([toastActivatorId('v1', false), toastActivatorId('v2', false), toastActivatorId('v1', true)]).toEqual([
      '{0eb40fa6-9b28-4538-a583-679947c6b19f}', '{f50caa06-6799-45ca-afe7-aea98ce974c1}', '{839177a7-7694-4097-81be-a14ea0da4bc4}',
    ]);
    const main = read('desktop', 'main.ts');
    const set = main.indexOf('app.setToastActivatorCLSID(toastId)');
    expect(set).toBeGreaterThan(main.indexOf('app.setAppUserModelId('));
    expect(set).toBeLessThan(main.indexOf('Notification.isSupported()'));
    expect(main.indexOf('const isolatedToasts =')).toBeLessThan(main.indexOf('v2ChannelEnvDefaults(process.env)'));
  });

  it('allows only an installed owner to use the presenter and migrate its own old shortcut', () => {
    const exe = 'C:\\Apps\\Lattice Aspect.exe', clsid = toastActivatorId('v2', false);
    let reads = 0, updates = 0, id = '';
    const installed = {
      exe, appData: 'C:\\Roaming', packaged: true, isolated: false, modelId: V2_APP_USER_MODEL_ID, clsid,
      exists: (file: string) => file === 'C:\\Apps\\Uninstall Lattice Aspect.exe',
      read: (file: string) => {
        expect(file).toBe('C:\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Lattice Aspect.lnk');
        reads++;
        return { target: exe, appUserModelId: V2_APP_USER_MODEL_ID, toastActivatorClsid: id };
      },
      update: (_file: string, target: string, value: string) => { updates++; id = value; return target === exe; },
    };
    for (const override of [{ packaged: false }, { isolated: true }, { exists: () => false }]) {
      expect(prepareWindowsToasts({ ...installed, ...override })).toBe(false);
    }
    expect(reads).toBe(0);
    expect(windowsToastProblem({ ...installed, isolated: true })).toContain('test copies of the app');
    expect(windowsToastProblem({ ...installed, read: () => { throw Error('missing'); } })).toContain('Start Menu shortcut is missing');
    const wrong = windowsToastProblem({ ...installed, read: () => ({ target: 'C:\\Other\\Lattice Aspect.exe' }) });
    expect(wrong).toContain('another copy');
    expect(wrong).not.toContain('Other');
    expect(windowsToastProblem({ ...installed, modelId: APP_USER_MODEL_ID })).toContain('another copy');
    expect(windowsToastProblem(installed)).toBeUndefined();
    expect(updates).toBe(0);
    expect(prepareWindowsToasts({ ...installed, read: () => { throw Error('missing'); } })).toBe(false);
    expect(prepareWindowsToasts({ ...installed, read: () => ({ target: 'C:\\Other\\Lattice Aspect.exe' }) })).toBe(false);
    expect(prepareWindowsToasts({ ...installed, modelId: APP_USER_MODEL_ID })).toBe(false);
    expect(prepareWindowsToasts(installed)).toBe(true);
    expect(updates).toBe(0);
    id = toastActivatorId('v1', false);
    expect(windowsToastProblem(installed)).toContain('is from an older version');
    expect(updates).toBe(0);
    expect(prepareWindowsToasts({ ...installed, update: () => false })).toBe(false);
    expect(prepareWindowsToasts({ ...installed, update: () => { id = ''; return true; } })).toBe(false);
    expect(windowsToastProblem({ ...installed, requireClsid: true })).toContain('couldn’t check the Start Menu shortcut');
    id = toastActivatorId('v1', false);
    expect(prepareWindowsToasts(installed)).toBe(true);
    expect(id).toBe(clsid);
    expect(prepareWindowsToasts(installed)).toBe(true);
    expect(updates).toBe(1);
  });

  it('shows the new name', () => {
    expect(PRODUCT_NAME).toBe('Lattice Aspect');
    expect(APP_NAME).toBe(PRODUCT_NAME);
    expect(windowTitle(false)).toBe('Lattice Aspect');
    expect(windowTitle(true)).toBe('Lattice Aspect — attached to existing service');
  });

  it('keeps the profile folder the first install made', () => {
    const appData = path.join('C:', 'Users', 'someone', 'AppData', 'Roaming');
    expect(PROFILE_FOLDER).toBe(FORMER_PRODUCT_NAME);
    expect(profileFolder(appData, { shared: false })).toBe(path.join(appData, 'Agentic OS'));
    expect(SHARED_PROFILE_FOLDER).toBe('Agentic OS Shared');
    expect(profileFolder(appData, { shared: true })).toBe(path.join(appData, 'Agentic OS Shared'));
    // a test's own profile wins, whichever build it is
    expect(profileFolder(appData, { profile: path.join(root, 'some-profile'), shared: true })).toBe(path.join(root, 'some-profile'));
  });

  it('keeps the Windows app id', () => {
    expect(APP_USER_MODEL_ID).toBe('local.lattice.agentic-os');
  });

  it('names the profile folder before anything reads a path or takes the single-instance lock', () => {
    const main = read('desktop', 'main.ts');
    const named = main.indexOf("app.setPath('userData', startup.userData);");
    expect(main.match(/app\.getPath\('appData'\)/g)).toHaveLength(1);
    expect(main).toContain("appDataDir: () => app.getPath('appData')");
    expect(main.indexOf('const startup = enforceDesktopStartupOrAbort(')).toBeLessThan(named);
    expect(named).toBeGreaterThan(0);
    expect(main.indexOf('app.setName(appDisplayName);')).toBeGreaterThan(0);
    expect(main.indexOf('app.setName(appDisplayName);')).toBeLessThan(named);
    expect(main).toContain('app.setAppUserModelId(shellAppUserModelId({ bundleAppId: bundle?.appId, channel: installChannel }));');
    // the name is set once, from the one helper, and the folder is never left to follow it
    expect(main.match(/app\.setName\(/g)).toHaveLength(1);
    expect(main.match(/app\.setPath\('userData'/g)).toHaveLength(1);
    for (const later of ["app.getPath('userData')", 'app.requestSingleInstanceLock()', 'app.whenReady()', 'session.defaultSession']) {
      const at = main.indexOf(later);
      expect(at, later).toBeGreaterThan(named);
    }
  });

  it('gives the beta the public name, separate profile and app ID, and no forced scheme registration', () => {
    const appData = path.join('C:', 'Users', 'someone', 'AppData', 'Roaming');
    expect(V2_APP_NAME).toBe('Lattice Aspect');
    expect(shellAppName('v1')).toBe('Lattice Aspect');
    expect(shellAppName('v2')).toBe('Lattice Aspect');
    expect(windowTitle(false, 'v2')).toBe('Lattice Aspect');
    expect(windowTitle(true, 'v2')).toBe('Lattice Aspect — attached to existing service');
    expect(V2_PROFILE_FOLDER).toBe('Lattice Aspect');
    expect(profileFolder(appData, { shared: false, channel: 'v2' })).toBe(path.join(appData, 'Lattice Aspect'));
    expect(profileFolder(appData, { shared: false, channel: 'v2' })).not.toBe(profileFolder(appData, { shared: false, channel: 'v1' }));
    expect(V2_APP_USER_MODEL_ID).toBe('app.lattice-aspect');
    expect(shellAppUserModelId({ channel: 'v2' })).toBe('app.lattice-aspect');
    expect(shellAppUserModelId({ channel: 'v2' })).not.toBe(APP_USER_MODEL_ID);
    const v1Builder = JSON.parse(read('electron-builder.json')) as { appId: string; executableName?: string; directories: { app: string; output: string } };
    const v2Builder = JSON.parse(read('electron-builder.v2.json')) as { appId: string; productName: string; executableName?: string; protocols?: unknown; directories: { app: string; output: string }; nsis: { shortcutName?: string; artifactName: string; allowToChangeInstallationDirectory?: boolean; include?: string } };
    expect(v2Builder.appId).toBe('app.lattice-aspect');
    expect(v2Builder.appId).not.toBe(v1Builder.appId);
    expect(v2Builder.productName).toBe('Lattice Aspect');
    expect(v2Builder.executableName).toBe('Lattice Aspect');
    expect(v2Builder.executableName).not.toBe(v1Builder.executableName);
    expect(v2Builder.directories.app).toBe('app-stage-v2');
    expect(v2Builder.directories.output).toBe('release/v2');
    expect(v2Builder.nsis.shortcutName).toBe('Lattice Aspect');
    expect(v2Builder.nsis.artifactName).toBe('Lattice-Aspect-Setup-${version}.${ext}');
    expect(v2Builder.nsis.allowToChangeInstallationDirectory).toBe(false);
    expect(v2Builder.nsis.include).toBe('desktop/installer-v2.nsh');
    expect(v2Builder.protocols).toBeUndefined();
  });

  it('builds an installer that upgrades the installation already there', () => {
    const builder = JSON.parse(read('electron-builder.json')) as { appId: string; productName: string; executableName?: string; nsis: { guid?: string; shortcutName?: string; artifactName: string } };
    // the NSIS GUID is derived from appId when none is set, so both stay as they were
    expect(builder.appId).toBe('local.lattice.agentic-os');
    expect(builder.nsis.guid).toBeUndefined();
    // what a person reads: the installer, the uninstall entry, the shortcuts, the program's description
    expect(builder.productName).toBe('Lattice Aspect');
    expect(builder.nsis.shortcutName).toBe('Lattice Aspect');
    // what the scripts and Windows find: the folder under Programs and the program in it, both named by this
    expect(builder.executableName).toBe('Agentic OS');
    expect(builder.nsis.artifactName).toBe('Agentic-OS-Setup-${version}.${ext}');
  });

  it('leaves the install scripts finding the program, and its window under either name', () => {
    const quit = read('scripts', 'quit-app.ps1');
    expect(quit).toContain('"$env:LOCALAPPDATA\\Programs\\Agentic OS\\Agentic OS.exe"');
    expect(quit).toContain("@('Lattice Aspect', 'Agentic OS')");
    expect(read('scripts', 'open-app.ps1')).toContain('"$env:LOCALAPPDATA\\Programs\\Agentic OS\\Agentic OS.exe"');
    const release = read('scripts', 'release.mjs');
    expect(release).toContain("path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Agentic OS')");
    expect(release).toContain("path.join(installed, 'Agentic OS.exe')");
    expect(release).toContain('/^Agentic-OS-Setup-.*\\.exe$/i');
  });

  it('has a tray icon for a dark and for a light taskbar, and the window and installer icon', () => {
    expect(trayIconFile(true)).toBe('tray-on-dark.ico');
    expect(trayIconFile(false)).toBe('tray-on-light.ico');
    for (const file of [trayIconFile(true), trayIconFile(false), 'icon.ico', 'icon.png']) {
      const bytes = fs.readFileSync(path.join(root, 'desktop', 'assets', file));
      expect(bytes.length, file).toBeGreaterThan(1000);
      // an .ico starts 00 00 01 00, a PNG with its signature
      if (file.endsWith('.ico')) expect([...bytes.subarray(0, 4)], file).toEqual([0, 0, 1, 0]);
      else expect(bytes.subarray(1, 4).toString('latin1'), file).toBe('PNG');
    }
    // the app's icon carries every size Windows asks for, 16 to 256
    const ico = fs.readFileSync(path.join(root, 'desktop', 'assets', 'icon.ico')), count = ico.readUInt16LE(4);
    const sizes = Array.from({ length: count }, (_, i) => ico[6 + 16 * i] || 256);
    expect(sizes).toEqual([16, 20, 24, 32, 40, 48, 64, 128, 256]);
  });

  it('holds the whole mark at every size of every icon, not a well-formed file with a cropped or empty picture', () => {
    // 2026-11-21: the first icons were drawn at once on one page and came out cropped (the 64 px one empty) inside a
    // valid .ico; the taskbar showed half an L. Each bitmap entry is read here: the mark spans most of its square.
    for (const file of ['icon.ico', trayIconFile(true), trayIconFile(false)]) {
      const ico = fs.readFileSync(path.join(root, 'desktop', 'assets', file)), count = ico.readUInt16LE(4);
      for (let i = 0; i < count; i++) {
        const e = 6 + 16 * i, size = ico[e] || 256, at = ico.readUInt32LE(e + 12);
        if (size >= 256) continue; // the 256 px entry is a PNG, the same picture as icon.png
        expect(ico.readUInt32LE(at), `${file} ${size}`).toBe(40); // a bitmap header
        let painted = 0, left = size, right = -1, top = size, bottom = -1;
        for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
          if (ico[at + 40 + ((size - 1 - y) * size + x) * 4 + 3]! <= 40) continue;
          painted++; left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
        }
        expect(painted / (size * size), `${file} ${size}: painted`).toBeGreaterThan(0.15);
        expect((right - left + 1) / size, `${file} ${size}: across`).toBeGreaterThan(0.7);
        expect((bottom - top + 1) / size, `${file} ${size}: down`).toBeGreaterThan(0.7);
      }
    }
  });
});
