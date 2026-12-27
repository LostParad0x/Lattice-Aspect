import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { urlAction, existingService, parseSettings, servicePort, serviceVerdict, validateRepo, popoutAllowed, browserRequestAllowed, clampBox, permissionAllowed, startsQuietly, AT_LOGIN_ARG, LOGIN_UPTIME_S, fallbackRepo } from './policy.js';
import { tmpDir } from '../server/__tests__/helpers.js';
import { probeService, type ServiceStatus } from '../server/lib/service-status.js';
import { pageProof } from '../server/lib/page-key.js';

const origin = 'http://127.0.0.1:4872';
describe('desktop trust boundaries', () => {
  it("grants the microphone, and since the shared call the camera and screen capture, to the app's own page in the main frame only (2026-10-29, 2026-11-22)", () => {
    const page = origin + '/';
    expect(permissionAllowed('media', page, origin, { mainFrame: true, mediaTypes: ['audio'] })).toBe(true);
    expect(permissionAllowed('media', page, origin, { requestingOrigin: origin, mediaType: 'audio' })).toBe(true);
    // the shared call (package 6A): the camera, and screen capture (the display-media handler grants only the picked source)
    expect(permissionAllowed('media', page, origin, { mainFrame: true, mediaTypes: ['audio', 'video'] })).toBe(true);
    expect(permissionAllowed('media', page, origin, { requestingOrigin: origin, mediaType: 'video' })).toBe(true);
    expect(permissionAllowed('display-capture', page, origin, { mainFrame: true })).toBe(true);
    for (const [why, ok] of [
      ['no media types', permissionAllowed('media', page, origin, { mainFrame: true, mediaTypes: [] })],
      ['a subframe', permissionAllowed('media', page, origin, { mainFrame: false, mediaTypes: ['audio'] })],
      ['a subframe\'s camera', permissionAllowed('media', page, origin, { mainFrame: false, mediaTypes: ['video'] })],
      ['a subframe\'s screen', permissionAllowed('display-capture', page, origin, { mainFrame: false })],
      ['another page\'s screen', permissionAllowed('display-capture', 'https://example.com/', origin, { mainFrame: true })],
      ['another page', permissionAllowed('media', 'https://example.com/', origin, { mainFrame: true, mediaTypes: ['audio'] })],
      ['a look-alike origin', permissionAllowed('media', origin + '.evil.test/', origin, { mainFrame: true, mediaTypes: ['audio'] })],
      ['a foreign requester', permissionAllowed('media', page, origin, { requestingOrigin: 'https://example.com', mediaType: 'audio' })],
      ['a foreign camera check', permissionAllowed('media', page, origin, { requestingOrigin: 'https://example.com', mediaType: 'video' })],
      ['notifications', permissionAllowed('notifications', page, origin, { mainFrame: true })],
      ['geolocation', permissionAllowed('geolocation', page, origin, { requestingOrigin: origin })],
    ] as const) expect(ok, why).toBe(false);
    // clipboard writes behave as before
    expect(permissionAllowed('clipboard-sanitized-write', page, origin, { mainFrame: true })).toBe(true);
    expect(permissionAllowed('clipboard-sanitized-write', page, origin, { requestingOrigin: origin })).toBe(true);
    expect(permissionAllowed('clipboard-sanitized-write', page, origin, { mainFrame: false })).toBe(false);
  });
  it('rejects malformed settings without promoting arbitrary JSON into desktop authority', () => {
    for (const value of [null, [], 'repo', { repoPath: 1 }, { startAtLogin: 'yes' }]) expect(() => parseSettings(value)).toThrow();
    expect(parseSettings({ repoPath: 'C:\\Dev\\Agentic-OS', startAtLogin: false, ignored: true })).toEqual({ repoPath: 'C:\\Dev\\Agentic-OS', startAtLogin: false });
  });
  it('finds the repository in its own checkout first, the older shells\' folder only when that holds a build, else none (upgrade plan 5.1)', () => {
    const own = tmpDir('aos-shell-own-'), legacy = tmpDir('aos-shell-legacy-'), nowhere = path.join(tmpDir('aos-shell-none-'), 'missing');
    const build = (dir: string) => { fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'agentic-os' })); fs.mkdirSync(path.join(dir, 'dist', 'server', 'server'), { recursive: true }); fs.writeFileSync(path.join(dir, 'dist', 'server', 'server', 'config.js'), ''); };
    // nothing anywhere: no repository is assumed, and the shell asks for one
    expect(fallbackRepo(own, undefined, nowhere)).toBeUndefined();
    expect(fallbackRepo(own, undefined, legacy)).toBeUndefined();
    build(legacy);
    expect(fallbackRepo(own, undefined, legacy)).toEqual({ dir: legacy, legacy: true });
    build(own);
    expect(fallbackRepo(own, undefined, legacy)).toEqual({ dir: own, legacy: false });
    // another package's folder is not taken for the repository
    fs.writeFileSync(path.join(own, 'package.json'), JSON.stringify({ name: 'agentic-os-desktop' }));
    expect(fallbackRepo(own, undefined, nowhere)).toBeUndefined();
  });
  it('starts quietly (shown without taking focus) when asked to, or when Windows started it at login (2026-11-03)', () => {
    expect(parseSettings({ startQuietly: true })).toEqual({ startQuietly: true });
    // anything but true is off, never an error
    expect(parseSettings({ startQuietly: 'yes' })).toEqual({});
    const at = (settings: object, argv: string[] = [], uptimeSeconds = 3600) => startsQuietly({ settings, argv, uptimeSeconds });
    expect(at({ startQuietly: true })).toBe(true);
    expect(at({}, ['electron.exe', AT_LOGIN_ARG])).toBe(true);
    // an older login item has no argument: a start just after Windows started counts, only while start at login is on
    expect(at({ startAtLogin: true }, [], LOGIN_UPTIME_S - 10)).toBe(true);
    expect(at({ startAtLogin: true }, [], LOGIN_UPTIME_S + 10)).toBe(false);
    expect(at({}, [], 30)).toBe(false);
    expect(at({ startAtLogin: false, startQuietly: false })).toBe(false);
  });
  it('parses closeBehavior (ask/tray/quit) and drops invalid values without throwing', () => {
    expect(parseSettings({ closeBehavior: 'ask' })).toEqual({ closeBehavior: 'ask' });
    expect(parseSettings({ closeBehavior: 'tray' })).toEqual({ closeBehavior: 'tray' });
    expect(parseSettings({ closeBehavior: 'quit' })).toEqual({ closeBehavior: 'quit' });
    for (const bad of ['invalid', 123, true, null]) {
      const parsed = parseSettings({ closeBehavior: bad });
      expect(parsed).toEqual({});
      expect('closeBehavior' in parsed).toBe(false);
    }
  });
  it('allows only its exact origin in the window and routes supported external destinations', () => {
    expect(urlAction(origin + '/projects?x=1', origin)).toBe('internal');
    for (const url of ['https://example.com/path', 'claude://claude.ai/epitaxy/local_5e1f0c2a-7d4b-4c1e-9a3f-0b6d2e8c4a11', 'codex://threads/01a0c0de-5a1e-7b2c-9d3e-4f5a6b7c8d90', 'hermes://open']) expect(urlAction(url, origin)).toBe('external');
    for (const url of ['http://127.0.0.1:4871', 'http://localhost:4872', origin + '.evil.test', 'file:///C:/Windows/System32/cmd.exe', 'data:text/html,x', 'javascript:alert(1)', 'https://user:password@example.com', 'codex://new?prompt=run', 'claude://claude.ai/epitaxy/local_123?prompt=run', 'hermes://run?command=bad', 'ms-settings:windowsupdate', 'https://example.com/\nfoo']) expect(urlAction(url, origin), url).toBe('deny');
  });

  it('opens only its own popout page as a window, under a plain frame name', () => {
    expect(popoutAllowed(origin + '/popout.html', 'dv-1-3', origin)).toBe(true);
    for (const [url, name] of [[origin + '/popout.html', 'bad name'], [origin + '/popout.html', ''], [origin + '/', 'dv-1'], [origin + '/api/export', 'dv-1'], ['http://127.0.0.1:4871/popout.html', 'dv-1'], ['https://example.com/popout.html', 'dv-1'], [origin + '/popout.html#x', 'dv-1'], ['http://user:pw@127.0.0.1:4872/popout.html', 'dv-1'], ['javascript:alert(1)', 'dv-1']]) expect(popoutAllowed(url!, name!, origin), `${url} ${name}`).toBe(false);
  });

  it('keeps Browser panel pages off the app service, local files and internal pages', () => {
    const ports = [4872];
    for (const url of ['https://example.com/', 'http://example.com:8080/x', 'http://localhost:5173/', 'http://127.0.0.1:3000/']) expect(browserRequestAllowed(url, ports, { topLevel: true }), url).toBe(true);
    for (const url of ['http://127.0.0.1:4872/', 'http://localhost:4872/api/health', 'http://[::1]:4872/', 'http://127.1.2.3:4872/', 'http://app.localhost:4872/', 'file:///C:/Windows/win.ini', 'chrome://settings', 'devtools://devtools/bundled/inspector.html', 'javascript:alert(1)', 'data:text/html,hi', 'https://user:pw@example.com/']) expect(browserRequestAllowed(url, ports, { topLevel: true }), url).toBe(false);
    // subresources may be data: and blob:, and websockets to other hosts, never to the service
    expect(browserRequestAllowed('data:image/png;base64,AAAA', ports)).toBe(true);
    expect(browserRequestAllowed('wss://example.com/socket', ports)).toBe(true);
    expect(browserRequestAllowed('ws://127.0.0.1:4872/api/terminals/x/socket', ports)).toBe(false);
  });

  it('fits saved window boxes onto the displays connected now', () => {
    const primary = { x: 0, y: 0, width: 1920, height: 1040 };
    const right = { x: 1920, y: 0, width: 2560, height: 1400 };
    expect(clampBox({ x: 100, y: 100, width: 800, height: 600 }, [primary, right])).toEqual({ x: 100, y: 100, width: 800, height: 600 });
    expect(clampBox({ x: 2200, y: 200, width: 900, height: 700 }, [primary, right])).toEqual({ x: 2200, y: 200, width: 900, height: 700 });
    // the right monitor is gone: the window comes back onto the primary display
    expect(clampBox({ x: 2200, y: 200, width: 900, height: 700 }, [primary])).toEqual({ x: 1020, y: 200, width: 900, height: 700 });
    // negative coordinates and a box larger than the display
    expect(clampBox({ x: -3000, y: -500, width: 4000, height: 3000 }, [primary])).toEqual({ x: 0, y: 0, width: 1920, height: 1040 });
  });

  it('validates ports and a built Lattice Aspect repository', () => {
    for (const value of [0, 65536, 1.2, 'abc', '']) expect(() => servicePort(value)).toThrow();
    expect(servicePort('4872')).toBe(4872);
    const repo = tmpDir();
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"agentic-os"}');
    expect(() => validateRepo(repo)).toThrow(/build is missing/);
    for (const file of ['dist/server/server/start.js', 'dist/server/server/config.js', 'dist/client/index.html']) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), '');
    }
    expect(validateRepo(repo)).toBe(fs.realpathSync.native(repo));
  });

  it('attaches only to a listener that proves it holds this data folder\'s key, over loopback HTTP (security review H1)', async () => {
    // a stand-in that answers as the service does: its health, and the proof under the key it was given
    const root = tmpDir(), key = 'k'.repeat(43);
    fs.writeFileSync(path.join(root, 'page.key'), `${key}\n`);
    let holds = key, name = 'agentic-os';
    const asked: string[] = [];
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      asked.push(`${url.pathname}${req.headers.cookie ? ' with a cookie' : ''}`);
      const nonce = url.searchParams.get('nonce') ?? '';
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(url.pathname === '/api/page/proof' ? { proof: pageProof(holds, port, nonce) } : { ok: true, name, dataDir: root }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      expect(await existingService(port, root)).toBe(`http://127.0.0.1:${port}`);
      // it says the same data folder as before, but holds another key: Agentic OS for another folder, or something else
      holds = 'o'.repeat(43);
      await expect(existingService(port, root)).rejects.toThrow(/could not prove it uses this data folder.*key was not sent/s);
      // no key in this folder yet: nothing of it has run, so there is nothing to prove or attach to
      await expect(existingService(port, tmpDir())).rejects.toThrow(/could not prove/);
      name = 'unrelated';
      await expect(existingService(port, root)).rejects.toThrow(/Another program on this PC is already using port/);
      // the key itself never went to the listener
      expect(asked.some((a) => a.includes('cookie'))).toBe(false);
      expect(asked.every((a) => a === '/api/health' || a === '/api/page/proof')).toBe(true);
    } finally { await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }); }
    expect(await probeService(port)).toEqual({ kind: 'free' });
  });

  it('decides each port from what answered and whether it proved the key (serviceVerdict)', () => {
    const at = (port: number): ServiceStatus => ({ kind: 'agentic-os', url: `http://127.0.0.1:${port}` });
    expect(serviceVerdict(4881, 4881, at(4881), true)).toEqual({ attach: 'http://127.0.0.1:4881' });
    expect(serviceVerdict(4871, 4881, at(4871), true)).toEqual({ attach: 'http://127.0.0.1:4871' });
    // the shell's own port: anything there that is not proven stops the start, and says why
    expect(serviceVerdict(4881, 4881, at(4881), false)).toMatchObject({ refuse: expect.stringMatching(/says it is Lattice Aspect but could not prove.*not sent/s) });
    expect(serviceVerdict(4881, 4881, { kind: 'occupied' }, false)).toMatchObject({ refuse: expect.stringMatching(/already using port 4881.*restart this PC, then open Lattice Aspect again/) });
    expect(serviceVerdict(4881, 4881, { kind: 'free' }, false)).toEqual({ next: true });
    // the older shells' port: passed over unless proven
    for (const status of [at(4871), { kind: 'occupied' } as const, { kind: 'free' } as const]) expect(serviceVerdict(4871, 4881, status, false)).toEqual({ next: true });
    // a proof only counts for a listener that said it is Agentic OS
    expect(serviceVerdict(4881, 4881, { kind: 'occupied' }, true)).toMatchObject({ refuse: expect.any(String) });
  });

  it('asks for the proof only with the folder\'s own key and only of what says it is Lattice Aspect, own port first (existingService)', async () => {
    const root = tmpDir();
    fs.writeFileSync(path.join(root, 'page.key'), `${'k'.repeat(43)}\n`);
    const fake = (answers: Record<number, ServiceStatus>, proven: number[]) => {
      const calls: string[] = [];
      return { calls, net: { probe: async (p: number) => { calls.push(`probe ${p}`); return answers[p] ?? { kind: 'free' }; }, prove: async (p: number, key: string) => { calls.push(`prove ${p} ${key === 'k'.repeat(43) ? 'with the key' : 'with another key'}`); return proven.includes(p); } } };
    };
    const own = fake({ 4881: { kind: 'agentic-os', url: 'http://127.0.0.1:4881' } }, [4881]);
    expect(await existingService(4881, root, own.net)).toBe('http://127.0.0.1:4881');
    expect(own.calls).toEqual(['probe 4881', 'prove 4881 with the key']);
    const older = fake({ 4871: { kind: 'agentic-os', url: 'http://127.0.0.1:4871' } }, [4871]);
    expect(await existingService(4881, root, older.net)).toBe('http://127.0.0.1:4871');
    expect(older.calls).toEqual(['probe 4881', 'probe 4871', 'prove 4871 with the key']);
    const other = fake({ 4871: { kind: 'agentic-os', url: 'http://127.0.0.1:4871' } }, []);
    expect(await existingService(4881, root, other.net)).toBeUndefined();
    const busy = fake({ 4871: { kind: 'occupied' } }, [4871]);
    expect(await existingService(4881, root, busy.net)).toBeUndefined();
    expect(busy.calls).toEqual(['probe 4881', 'probe 4871']);
    const empty = fake({ 4881: { kind: 'agentic-os', url: 'http://127.0.0.1:4881' } }, [4881]);
    await expect(existingService(4881, tmpDir(), empty.net)).rejects.toThrow(/could not prove/);
    expect(empty.calls).toEqual(['probe 4881']);
  });

});

describe('opening outside Lattice Aspect (2026-10-22)', () => {
  it('opens documents, media and CAD files, and refuses anything that can run code, with the reason', async () => {
    const { openRefusal } = await import('./policy.js');
    for (const f of ['C:\\p\\Note.md', 'C:\\p\\part.STL', 'C:\\p\\case.3mf', 'C:\\p\\a.step', 'C:\\p\\b.f3d', 'C:\\p\\Game.uproject', 'C:\\p\\scene.blend', 'C:\\p\\scene.max', 'C:\\p\\rig.mb', 'C:\\p\\m.glb', 'C:\\p\\doc.pdf', 'C:\\p\\shot.png', 'C:\\p\\clip.mp4']) expect(openRefusal(f), f).toBeUndefined();
    for (const f of ['C:\\p\\setup.exe', 'C:\\p\\run.bat', 'C:\\p\\x.cmd', 'C:\\p\\x.ps1', 'C:\\p\\x.psm1', 'C:\\p\\x.vbs', 'C:\\p\\x.js', 'C:\\p\\x.jse', 'C:\\p\\x.wsf', 'C:\\p\\x.msi', 'C:\\p\\x.msix', 'C:\\p\\x.lnk', 'C:\\p\\x.url', 'C:\\p\\x.reg', 'C:\\p\\x.scr', 'C:\\p\\x.cpl', 'C:\\p\\x.hta', 'C:\\p\\x.jar', 'C:\\p\\x.COM', 'C:\\p\\page.html']) expect(openRefusal(f), f).toMatch(/can run code/);
    expect(openRefusal('C:\\p\\Makefile')).toMatch(/without an extension/);
    expect(openRefusal('C:\\p\\data.sqlite')).toMatch(/documents, media and CAD/);
  });
  it('keeps launcher apps only as .exe entries it can trust; anything else is dropped, never repaired', async () => {
    const { parseSettings, launcherApp } = await import('./policy.js');
    const good = { id: 'app_0123456789ab', name: 'Bambu Studio', exe: 'C:\\Program Files\\Bambu Studio\\bambu-studio.exe' };
    expect(parseSettings({ apps: [good, { ...good, id: 'bad' }, { ...good, id: 'app_aaaaaaaaaaaa', exe: 'C:\\x\\run.bat' }, { ...good, id: 'app_bbbbbbbbbbbb', exe: 'relative.exe' }, 'x'] }).apps).toEqual([good]);
    expect(parseSettings({ repoPath: 'C:\\r' })).toEqual({ repoPath: 'C:\\r', startAtLogin: undefined });
    expect(launcherApp({ ...good, confirmedAt: '2026-10-22T00:00:00Z' })).toEqual({ ...good, confirmedAt: '2026-10-22T00:00:00Z' });
  });
  it('accepts only an existing .exe as an app, by its real path', async () => {
    const { validateAppExe } = await import('./policy.js');
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'Tool.exe'), 'MZ');
    fs.writeFileSync(path.join(dir, 'tool.bat'), '@echo');
    expect(validateAppExe(path.join(dir, 'Tool.exe'))).toBe(fs.realpathSync.native(path.join(dir, 'Tool.exe')));
    expect(() => validateAppExe(path.join(dir, 'tool.bat'))).toThrow(/program/);
    expect(() => validateAppExe(path.join(dir, 'missing.exe'))).toThrow();
    expect(() => validateAppExe('Tool.exe')).toThrow(/program/);
  });
  it('checks a resolved target again: its own real path, inside its root, the expected kind, never credentials-like', async () => {
    const { checkTarget } = await import('./policy.js');
    const root = fs.realpathSync.native(tmpDir()), outside = fs.realpathSync.native(tmpDir());
    fs.mkdirSync(path.join(root, 'models'));
    fs.writeFileSync(path.join(root, 'models', 'part.stl'), 'x');
    fs.writeFileSync(path.join(root, 'id.pem'), 'x');
    fs.writeFileSync(path.join(outside, 'x.stl'), 'x');
    fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
    const file = path.join(root, 'models', 'part.stl');
    expect(checkTarget({ abs: file, rootPath: root, kind: 'file' }, 'file')).toBe(file);
    expect(checkTarget({ abs: root, rootPath: root, kind: 'dir' }, 'either')).toBe(root);
    expect(() => checkTarget({ abs: path.join(root, 'linked', 'x.stl'), rootPath: root, kind: 'file' }, 'file')).toThrow(/leaves its folder/);
    expect(() => checkTarget({ abs: path.join(outside, 'x.stl'), rootPath: root, kind: 'file' }, 'file')).toThrow(/leaves its folder/);
    expect(() => checkTarget({ abs: path.join(root, 'id.pem'), rootPath: root, kind: 'file' }, 'file')).toThrow(/passwords or keys/);
    expect(() => checkTarget({ abs: path.join(root, 'models'), rootPath: root, kind: 'dir' }, 'file')).toThrow(/not a file/);
    expect(() => checkTarget({ abs: file, rootPath: root, kind: 'dir' }, 'either')).toThrow();
    expect(() => checkTarget({ abs: path.join(root, 'gone.stl'), rootPath: root, kind: 'file' }, 'file')).toThrow(/no longer exists/);
    expect(() => checkTarget({ abs: 'models\\part.stl', rootPath: root, kind: 'file' }, 'file')).toThrow(/cannot use/);
  });
});
