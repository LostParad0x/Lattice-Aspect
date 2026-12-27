import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startFailureText } from './startup-visibility.js';
import { asksForRepository, enforceDesktopStartupOrAbort, installedRuntimeRoot, resolveDesktopRepoCandidate } from './startup-guard.js';
import { shellAppUserModelId } from './identity.js';
import { AT_LOGIN_ARG, parseSettings } from './policy.js';

const roots: string[] = [];
const stamp = 'a'.repeat(64);
function fixture(marker: object) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-standalone-'));
  roots.push(root);
  const appRoot = path.join(root, 'app.asar');
  const runtime = path.join(root, 'runtime');
  const manifest = path.join(runtime, 'dist/build-manifest.json');
  fs.mkdirSync(path.join(appRoot, 'app-dist'), { recursive: true });
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'app-dist/channel.json'), JSON.stringify(marker));
  return { appRoot, runtime, manifest };
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe('installed v2 service', () => {
  it('relocates the startup chunks without moving worker URLs or duplicating shared state', async () => {
    const { runtime } = fixture({ channel: 'v2', runtime: 'installed' });
    const dir = path.join(runtime, 'dist', 'server');
    const write = (name: string, code: string) => {
      const file = path.join(dir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, code);
    };
    write('package.json', '{"type":"module"}');
    write('server/config.js', "export const shared = {}; export const at = import.meta.url;");
    write('server/start.js', [
      "export { shared } from './config.js'; export const later = () => import('./lazy.js');",
      "export { generateKeyPairFromSeed, publicKeyFromRaw } from '@libp2p/crypto/keys';",
      "export { peerIdFromPublicKey, peerIdFromString } from '@libp2p/peer-id';",
      "import { Hono } from 'hono'; import { z } from 'zod'; import { z as legacy } from 'zod/v3';",
      "export const api = new Hono().get('/', c => c.text(z.string().parse(legacy.string().parse('ready'))));",
    ].join('\n'));
    write('server/lazy.js', "export const worker = new URL('./worker.js', import.meta.url).href; export const literal = 'import.meta.url';");
    for (const name of ['runtime-host/host-process', 'terminal/terminal-host-process']) {
      write('server/' + name + '.js', "export { shared } from '../config.js'; export const at = import.meta.url;");
    }
    // Exercise the production ESM resolver. Vitest's transformed import.meta
    // lacks Node's resolve() and does not use the installed export conditions.
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { bundleDesktopService } from './scripts/bundle-desktop-service.mjs';
      await bundleDesktopService(process.argv[1]);
      await assert.rejects(bundleDesktopService(process.argv[1]), /fresh/);
    `, dir], { windowsHide: true, timeout: 10_000 });
    // Exercise actual Node resolution from a different install location, outside Vitest's transform cache.
    const moved = path.join(runtime, 'installed copy #2');
    fs.cpSync(dir, moved, { recursive: true });
    const check = `
      import assert from 'node:assert/strict';
      const config = await import('./server/config.js');
      const start = await import('./server/start.js');
      assert.equal(config.shared, start.shared);
      // The relocated fixture has no installed libraries. Both schema versions and routing must work there.
      assert.equal(await (await start.api.request('/')).text(), 'ready');
      const key = await start.generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(3));
      const peer = start.peerIdFromPublicKey(start.publicKeyFromRaw(key.publicKey.raw));
      assert.equal(start.peerIdFromString(peer.toString()).toString(), peer.toString());
      assert.equal(config.at, new URL('./server/config.js', import.meta.url).href);
      for (const name of ['runtime-host/host-process', 'terminal/terminal-host-process']) {
        const url = new URL('./server/' + name + '.js', import.meta.url);
        const host = await import(url);
        assert.equal(host.shared, config.shared);
        assert.equal(host.at, url.href);
      }
      const lazy = await start.later();
      assert.equal(lazy.worker, new URL('./server/worker.js', import.meta.url).href);
      assert.equal(lazy.literal, 'import.meta.url');
    `;
    fs.writeFileSync(path.join(moved, 'verify.mjs'), check);
    execFileSync(process.execPath, ['verify.mjs'], { cwd: moved, windowsHide: true, timeout: 10_000 });
  });
  it('starts with an explicit profile when the Windows roaming folder is absent and guards a failed default lookup', () => {
    const { appRoot } = fixture({ channel: 'v2', runtime: 'installed' });
    const calls: Array<string | number> = [];
    const hooks = { writeError: (s: string) => calls.push(s), appExit: (c: number) => calls.push(c), processExit: (c: number) => calls.push(c) };
    const base = { appRoot, shared: false, env: {}, appDataDir: () => { throw Error('Roaming unavailable'); } };
    const profile = path.join(appRoot, '..', 'private-profile');
    expect(enforceDesktopStartupOrAbort({ ...base, profile }, hooks)).toEqual({ channel: 'v2', userData: profile });
    expect(calls).toEqual([]);
    expect(() => enforceDesktopStartupOrAbort(base, hooks)).toThrow(/Roaming unavailable/);
    expect(calls).toEqual([expect.stringContaining('Roaming unavailable'), 2, 2]);
  });

  it('explains a conflicting override before exit even without a console and never reveals its value', () => {
    const { appRoot } = fixture({ channel: 'v2', runtime: 'installed' });
    const calls: Array<string | number> = [];
    const home = path.join(appRoot, 'private-name');
    const input = { appRoot, home, shared: false, profile: path.join(appRoot, 'profile'), appDataDir: '',
      env: { AGENTIC_OS_LOCAL_DIR: home, LOCALAPPDATA: path.join(home, 'AppData', 'Local') } };
    expect(() => enforceDesktopStartupOrAbort(input, {
      writeError: () => { throw Error('closed'); },
      showError: msg => { calls.push(msg); throw Error('unavailable'); },
      appExit: code => calls.push(code), processExit: code => calls.push(code),
    })).toThrow(/overlaps/);
    expect(calls).toEqual([expect.stringMatching(/AGENTIC_OS_LOCAL_DIR.*choose a separate folder/), 2, 2]);
    expect(calls[0]).not.toContain('private-name');
  });

  it('uses the stamped runtime across an upgrade with a saved developer path and preserves explicit choices', () => {
    const { appRoot, runtime, manifest } = fixture({ channel: 'v2', runtime: 'installed' });
    fs.writeFileSync(manifest, JSON.stringify({ stamp, buildId: 'd'.repeat(64) }));
    const installedRoot = installedRuntimeRoot(appRoot, stamp);
    expect(installedRoot).toBe(runtime);
    const base = { appRoot, installedRoot, installChannel: 'v2' as const, bundle: false, envRepo: 'old', savedRepoPath: 'obsolete' };
    expect(resolveDesktopRepoCandidate(base)).toBe(runtime);
    const choice = parseSettings({ repoPath: 'older', installedRepoPath: 'chosen' });
    expect(resolveDesktopRepoCandidate({ ...base, ...choice })).toBe('chosen');
    expect(resolveDesktopRepoCandidate({ ...base, ...choice, cliRepo: 'cli' })).toBe('cli');
    expect(choice.repoPath).toBe('older');
  });
  it('refuses missing or mismatched service bytes instead of falling back to an old saved path', () => {
    const { appRoot, manifest } = fixture({ channel: 'v2', runtime: 'installed' });
    expect(() => installedRuntimeRoot(appRoot, stamp)).toThrow(/Reinstall/);
    fs.writeFileSync(manifest, JSON.stringify({ stamp: 'b'.repeat(64), buildId: 'd'.repeat(64) }));
    expect(() => installedRuntimeRoot(appRoot, stamp)).toThrow(/another version/);
    expect(() => installedRuntimeRoot(appRoot, undefined)).toThrow(/is damaged/);
  });
  it('never asks an installed release for a repository, damaged or not, and says in plain words what to do', () => {
    const { appRoot } = fixture({ channel: 'v2', runtime: 'installed' });
    expect(asksForRepository({ packaged: true, bundle: false, appRoot })).toBe(false);
    expect(asksForRepository({ packaged: true, bundle: false, appRoot: fixture({ channel: 'v2', runtime: 'broken' }).appRoot })).toBe(false);
    expect(asksForRepository({ packaged: true, bundle: true, appRoot })).toBe(false);
    // a run from source, and a shell packaged for a checkout, still do
    expect(asksForRepository({ packaged: false, bundle: false, appRoot })).toBe(true);
    expect(asksForRepository({ packaged: true, bundle: false, appRoot: fixture({ channel: 'v2', defaultRepo: 'linked' }).appRoot })).toBe(true);
    const plain = startFailureText('The app window took too long to load.');
    expect(plain).toMatch(/^The app window took too long to load\.\n\nOpen Lattice Aspect again\..*restart this PC/s);
    expect(plain).not.toMatch(/repository|port|service|npm/i);
    // a reason that already says what to do is not followed by other advice
    for (const said of ['This copy of Lattice Aspect is damaged. Reinstall Lattice Aspect.', 'Close that program or restart this PC, then open Lattice Aspect again.']) expect(startFailureText(said)).toBe(said);
    expect(startFailureText('x', true)).toMatch(/repository/);
  });
  it('removes its own start at login on removal only, and only while that entry starts this installation', () => {
    const source = fs.readFileSync('desktop/installer-v2.nsh', 'utf8').replaceAll('\r\n', '\n');
    const macro = source.match(/!macro customUnInstall\s+([\s\S]*?)!macroend/)?.[1] ?? '';
    const run = 'HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "${APP_ID}"';
    const at = macro.indexOf(`ReadRegStr $0 ${run}`);
    expect(at).toBeGreaterThan(macro.indexOf('${IfNot} ${isUpdated}'));
    expect(macro.slice(0, at)).toMatch(/\$\{If\} \$INSTDIR == "\$LOCALAPPDATA\\Programs\\Lattice Aspect"\s+$/);
    const guarded = macro.slice(at);
    // what Electron writes for this program: in quotes, with the login argument; an older copy wrote none
    expect(guarded).toMatch(/\$\{If\} \$0 == '"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" --at-login'\s+\$\{OrIf\} \$0 == '"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"'\s+DeleteRegValue/);
    expect(guarded).toContain(`DeleteRegValue ${run}`);
    expect(guarded).toContain('DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run" "${APP_ID}"');
    expect(macro.match(/DeleteRegValue/g)).toHaveLength(2);
    // the value's name is the app's id, which the desktop also gives Windows (desktop/identity.ts)
    expect(JSON.parse(fs.readFileSync('electron-builder.v2.json', 'utf8')).appId).toBe(shellAppUserModelId({ channel: 'v2' }));
    expect(AT_LOGIN_ARG).toBe('--at-login');
  });
  it('includes the runtime and native terminal but filters publisher metadata and refuses foreign files', async () => {
    const { copyInstalledRuntime, VOICE_WORKER } = await import('../scripts/package-v2-standalone.mjs');
    const { runtime } = fixture({ channel: 'v2', runtime: 'installed' });
    const required = ['package.json', 'dist/build-manifest.json', 'dist/client/index.html', 'dist/server/server/config.js',
      'dist/server/server/start.js', 'dist/server/server/voice/talk/speech/kokoro-cmudict-en.txt', 'dist/server/server/machines/helper.mjs', 'dist/server/server/machines/engine-lock.json', 'node_modules/node-pty/prebuilds/win32-x64/conpty.node',
      'node_modules/node-pty/prebuilds/win32-x64/conpty/conpty.dll', 'node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe'];
    const write = (name: string) => {
      const file = path.join(runtime, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, name);
    };
    const to = path.join(runtime, '..', 'out');
    expect(() => copyInstalledRuntime(runtime, to)).toThrow(/Missing/);
    required.forEach(write);
    expect(() => copyInstalledRuntime(runtime, to)).toThrow(/Missing runtime component CHANGELOG\.md/);
    write('CHANGELOG.md');
    const helpers = ['job-lease.mjs', 'release-prune.mjs', 'build-identity.mjs', 'claude-statusline.mjs'];
    for (const helper of helpers) {
      expect(() => copyInstalledRuntime(runtime, to)).toThrow(/Missing runtime component scripts/);
      write('scripts/' + helper);
    }
    for (const file of VOICE_WORKER) {
      expect(() => copyInstalledRuntime(runtime, to)).toThrow(/Missing runtime component vendor/);
      write(file);
    }
    const foreign = ['node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe',
      'node_modules/nested/node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64-musl/claude',
      'node_modules/node-pty/prebuilds/win32-arm64/conpty/conpty.dll',
      'node_modules/node-pty/prebuilds/darwin-x64/pty.node', 'node_modules/node-pty/third_party/conpty/1.23/win10-arm64/OpenConsole.exe'];
    foreign.forEach(write);
    write('node_modules/node-pty/third_party/conpty/1.23/win10-x64/OpenConsole.exe');
    write('node_modules/lib0/.claude/settings.local.json');
    write('node_modules/sdk/credentials.js');
    write('node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs');
    write('node_modules/sherpa-onnx-win-x64/sherpa.node');
    copyInstalledRuntime(runtime, to);
    for (const name of [...required, ...VOICE_WORKER, 'CHANGELOG.md', 'node_modules/sdk/credentials.js', 'node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs',
      'node_modules/sherpa-onnx-win-x64/sherpa.node']) expect(fs.readFileSync(path.join(to, name), 'utf8')).toBe(name);
    expect(fs.existsSync(path.join(to, 'node_modules/lib0/.claude'))).toBe(false);
    expect(fs.existsSync(path.join(to, 'node_modules/node-pty/third_party/conpty/1.23/win10-x64/OpenConsole.exe'))).toBe(true);
    for (const name of foreign) expect(fs.existsSync(path.join(to, name))).toBe(false);
    expect(fs.readdirSync(path.join(to, 'scripts')).sort()).toEqual([...helpers].sort());
    expect(() => copyInstalledRuntime(runtime, to)).toThrow(/reuse/);
    write('scripts/other.mjs');
    expect(() => copyInstalledRuntime(runtime, to + '-script')).toThrow(/Unexpected runtime entry/);
    fs.unlinkSync(path.join(runtime, 'scripts/other.mjs'));
    write('vendor/hermes-live-voice/patches/0001.patch');
    expect(() => copyInstalledRuntime(runtime, to + '-patch')).toThrow(/Unexpected runtime entry vendor.hermes-live-voice.patches/);
    fs.rmSync(path.join(runtime, 'vendor/hermes-live-voice/patches'), { recursive: true });
    write('private-notes.md');
    expect(() => copyInstalledRuntime(runtime, to + '-extra')).toThrow(/Unexpected runtime entry private-notes/);
    fs.unlinkSync(path.join(runtime, 'private-notes.md'));
    write('node_modules/sdk/.env');
    expect(() => copyInstalledRuntime(runtime, to + '-invalid')).toThrow(/Unexpected/);
  });

  it('carries every file of the GPT-Live worker that a call runs, so an installed copy can make one (2026-12-24)', async () => {
    const { VOICE_WORKER } = await import('../scripts/package-v2-standalone.mjs');
    const root = 'vendor/hermes-live-voice/', listed = VOICE_WORKER.map((f: string) => f.replaceAll(path.sep, '/'));
    for (const f of listed) expect(fs.existsSync(f), f).toBe(true);
    // every Python file beside the script, and the text file it reads: a new one in the source must be listed too
    const python = fs.readdirSync(root + 'dashboard', { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.py')).map((f) => root + 'dashboard/' + f.replaceAll(path.sep, '/'));
    expect(python).toContain(root + 'dashboard/headless_stdio.py');
    expect([...python, root + 'language_directive.txt', root + 'LICENSE', root + 'NOTICE.md'].sort()).toEqual([...listed].sort());
    // where the service looks from an installed copy's own folder, which is where they are put
    const { locateWorker } = await import('../server/voice/live-worker');
    const app = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-voice-worker-')); roots.push(app);
    for (const f of VOICE_WORKER) { fs.mkdirSync(path.dirname(path.join(app, f)), { recursive: true }); fs.copyFileSync(f, path.join(app, f)); }
    expect(locateWorker(app, { PATH: '' }).missing.join(' ')).not.toContain('Part of voice is missing');
  });

  it('builds the service one way everywhere with every file it reads from beside its code', async () => {
    const { SERVER_DATA } = await import('../scripts/server-data.mjs');
    const read = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === '__tests__' ? [] : read(path.join(dir, e.name))) : /(?<!\.test)\.ts$/.test(e.name) ? [path.join(dir, e.name)] : []));
    const opened = read('server').flatMap((file) => [...fs.readFileSync(file, 'utf8').matchAll(/new URL\('(\.{1,2}\/[^']+\.(?!js'|ts')\w+)', import\.meta\.url\)/g)].map((m) => path.join(path.dirname(file), m[1]!).replaceAll(path.sep, '/')));
    expect(opened).toContain('server/machines/helper.mjs'); expect(opened.filter((f) => !SERVER_DATA.includes(f))).toEqual([]);
    for (const f of SERVER_DATA) expect(fs.existsSync(f), f).toBe(true);
    expect(JSON.parse(fs.readFileSync('package.json', 'utf8')).scripts['build:server']).toContain('scripts/server-data.mjs');
    for (const f of ['scripts/check-isolated.mjs', 'scripts/package-v2-standalone.mjs']) expect(fs.readFileSync(f, 'utf8')).toMatch(/copyServerData\(/);
  });
  it('refuses agent programs in both the payload and the desktop archive, including unfamiliar executables', async () => {
    const { assertNoBundledAgent, skipPackageMetadata } = await import('../scripts/package-v2-standalone.mjs');
    expect(skipPackageMetadata('node_modules/@anthropic-ai/claude-agent-sdk-win32-x64')).toBe(true);
    expect(skipPackageMetadata('node_modules/@anthropic-ai/claude-agent-sdk/package.json')).toBe(false);
    for (const name of ['resources/runtime/node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/package.json',
      'resources/app.asar/node_modules/@openai/codex/bin/codex.js', 'resources/runtime/node_modules/@google/gemini-cli/package.json',
      'resources/native-bin/Claude.EXE', 'resources/other.exe', 'resources/opencode.cmd', 'bin/agy', 'bin/grok.ps1',
      'bin/hermes.bat', 'other/OpenConsole.exe', 'resources/app.asar/elevate.exe']) {
      expect(() => assertNoBundledAgent(name)).toThrow(/Unexpected program/);
    }
    for (const name of ['resources/elevate.exe', 'resources/native-bin/lattice-process-broker.exe', 'Lattice Aspect.exe',
      'resources/runtime/node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe',
      'resources/runtime/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs', 'dist/server/providers/claude.js']) {
      expect(() => assertNoBundledAgent(name)).not.toThrow();
    }
  });
  it('keeps linked shells independent and refuses ambiguous layouts', () => {
    expect(installedRuntimeRoot(fixture({ channel: 'v2', defaultRepo: 'linked' }).appRoot, stamp)).toBeUndefined();
    for (const marker of [{ channel: 'v2', runtime: 'installed', defaultRepo: 'linked' }, { channel: 'v1', runtime: 'installed' }, { channel: 'v2', runtime: '../another' }]) {
      expect(() => installedRuntimeRoot(fixture(marker).appRoot, stamp)).toThrow(/is damaged/);
    }
  });
});
