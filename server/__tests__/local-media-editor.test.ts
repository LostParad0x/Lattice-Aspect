import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, call, NO_PAGE_KEY } from './helpers.js';
import { LocalMedia } from '../local-media/service.js';
import { hasManagerPackage } from '../local-media/comfyui.js';
import { LOCAL_PAGE_CSP, serveClient } from '../app.js';
import { MANAGER_FLAG, RESTART_MAX, comfyCommand, guardLine, mediaProfileProblems, normaliseMediaProfile, startableProfile } from '../../shared/local-media.js';

/**
 * The Advanced Workflow Editor's engine side (2026-11-22, docs/LOCAL-MEDIA.md "Two modes"): one press (POST
 * /api/local-media/quick-start), ComfyUI-Manager as a profile's switch, the restart ComfyUI-Manager asks for through the
 * launcher's handshake (__COMFY_CLI_SESSION__ and its .reboot file), and the page policy that lets a browser tab frame a
 * page on 127.0.0.1. Every install is a folder written under the temp folder and every ComfyUI the stand-in
 * fixtures/fake-comfyui.cjs run by node in place of python.exe on a free port; each ends itself within 20 s and each test ends
 * what it started by its handle. No real ComfyUI or Python is run.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const COMFY = path.join(here, 'fixtures', 'fake-comfyui.cjs');
const children: ChildProcess[] = [];
const dirs: string[] = [];
const services: LocalMedia[] = [];

afterEach(async () => {
  for (const s of services.splice(0)) await s.shutdown().catch(() => undefined);
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) { try { c.kill(); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a log still open: left for the OS */ } }
});

const write = (file: string, text = '') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
function sandbox(o: { manager?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'lme-'));
  dirs.push(dir);
  const added = path.join(dir, 'Comfy AMD'), root = path.join(added, 'ComfyUI_windows_portable');
  write(path.join(root, 'python_embeded', 'python.exe'), 'not a real python');
  write(path.join(root, 'ComfyUI', 'main.py'), '# stand-in main.py\n');
  fs.mkdirSync(path.join(root, 'ComfyUI', 'comfy'), { recursive: true });
  write(path.join(root, 'ComfyUI', 'comfyui_version.py'), '__version__ = "0.42.1"\n');
  // ComfyUI-Manager's package where the owner's 0.42.1 build has it (a fresh v0.46.0 build has none: manager false)
  if (o.manager !== false) write(path.join(root, 'python_embeded', 'Lib', 'site-packages', 'comfyui_manager', '__init__.py'), '# stand-in\n');
  return { dir, data: path.join(dir, 'data'), added, root };
}
async function freePort(): Promise<number> {
  return new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
}
function holdPort(port: number): Promise<net.Server> {
  return new Promise((resolve) => { const s = net.createServer(); s.listen(port, '127.0.0.1', () => resolve(s)); });
}
type Seen = Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }>;
function standin(mode: () => string = () => 'ok', seen: Seen = []) {
  return (command: string, args: string[], options: SpawnOptions) => {
    seen.push({ command, args, env: options.env ?? {} });
    const c = nodeSpawn(process.execPath, [COMFY, ...args], { ...options, env: { ...options.env, STANDIN_MODE: mode(), STANDIN_LIFE_MS: '20000' } });
    children.push(c);
    return c;
  };
}
function media(s: ReturnType<typeof sandbox>, more: Partial<ConstructorParameters<typeof LocalMedia>[0]> = {}): LocalMedia {
  const m = new LocalMedia({ dataDir: s.data, spawn: standin(), pollMs: 100, graceMs: 500, guardEveryMs: 60_000, commandLineOf: async () => null, ...more });
  services.push(m);
  return m;
}
const until = async (ok: () => boolean, ms = 15_000) => { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 50)); } };

describe('ComfyUI-Manager as a profile\'s switch', () => {
  it('sends --enable-manager when on, after the memory flags; true or false only; a profile saved before reads as off', () => {
    const portable = { kind: 'portable' as const, python: 'F:\\C\\python_embeded\\python.exe', mainArg: 'ComfyUI\\main.py', root: 'F:\\C' };
    expect(comfyCommand(portable, { port: 8190, memory: ['dynamic-vram', 'fast-disk'], manager: true }).args).toEqual(['-s', 'ComfyUI\\main.py', '--windows-standalone-build', '--listen', '127.0.0.1', '--port', '8190', '--disable-auto-launch', '--enable-dynamic-vram', '--fast-disk', MANAGER_FLAG]);
    expect(comfyCommand(portable, { port: 8190, memory: [] }).args).not.toContain(MANAGER_FLAG);
    const ok = { name: 'ComfyUI', install: 'a1b2c3d4', port: 8190, memory: [] };
    expect(mediaProfileProblems({ ...ok, manager: true })).toEqual([]);
    expect(mediaProfileProblems({ ...ok, manager: 'yes' })).toEqual(['"manager" must be true or false.']);
    expect(normaliseMediaProfile({ ...ok, memory: [], manager: true }, 'e5f6a7b8')).toEqual({ id: 'e5f6a7b8', ...ok, manager: true });
    expect(normaliseMediaProfile({ ...ok, memory: [], manager: false }, 'e5f6a7b8')).toEqual({ id: 'e5f6a7b8', ...ok });
  });

  it('the memory guard\'s line for the editor\'s bar, and the profile one press starts', () => {
    const GIB = 1024 ** 3;
    expect(guardLine({ guard: { watching: true, everySec: 3, lastAvailableBytes: 38.25 * GIB }, memoryFloorGiB: 4 })).toBe('Memory guard: 38.3 GiB of RAM available; it ends ComfyUI under 4 GiB.');
    expect(guardLine({ guard: { watching: false, everySec: 3 }, memoryFloorGiB: 6 })).toBe('Memory guard: it ends ComfyUI when the PC\'s available RAM stays under 6 GiB.');
    const v = (id: string, command: boolean) => ({ profile: { id }, ...(command ? { command: {} } : {}) }) as never;
    expect(startableProfile([v('a', false), v('b', true), v('c', true)], 'c')).toMatchObject({ profile: { id: 'c' } });
    expect(startableProfile([v('a', false), v('b', true)], 'a')).toMatchObject({ profile: { id: 'b' } });
    expect(startableProfile([v('a', false)])).toBeUndefined();
  });
});

describe('one press: POST /api/local-media/quick-start', () => {
  it('with no ComfyUI added it says so and starts nothing', async () => {
    const m = media(sandbox());
    await expect(m.quickStart({})).rejects.toThrow('No ComfyUI is added yet. Add the folder it is in under Setup first.');
    expect(children).toHaveLength(0);
  });

  it('with an install and no profile: makes one on the first free port with dynamic VRAM, disk offload, no pinned memory and ComfyUI-Manager on, and starts it', async () => {
    const s = sandbox(), held = await freePort(), free = await freePort(), seen: Seen = [];
    const busy = await holdPort(held);
    try {
      const m = media(s, { spawn: standin(() => 'ok', seen), quickPorts: [held, free] });
      await m.addInstalls({ folder: s.added });
      const r = await m.quickStart({});
      expect(r.created).toBe(true);
      expect(r.profile).toMatchObject({ state: 'starting', profile: { name: 'ComfyUI', port: free, memory: ['dynamic-vram', 'fast-disk', 'disable-pinned-memory'], manager: true } });
      expect(seen[0]!.args).toEqual(['-s', 'ComfyUI\\main.py', '--windows-standalone-build', '--listen', '127.0.0.1', '--port', String(free), '--disable-auto-launch', '--enable-dynamic-vram', '--fast-disk', '--disable-pinned-memory', '--enable-manager']);
      await m.settled(r.profile.profile.id);
      expect(m.get(r.profile.profile.id).state).toBe('running');
      // pressed again while it runs: the same one, nothing new
      expect(await m.quickStart({})).toEqual({ profile: m.get(r.profile.profile.id), created: false });
      expect(children).toHaveLength(1);
    } finally { await new Promise<void>((done) => busy.close(() => done())); }
  });

  it('an install without the comfyui_manager package (a fresh v0.46.0 portable build): the new profile has the Manager off, so ComfyUI is not told to load what is not there', async () => {
    const s = sandbox({ manager: false }), free = await freePort(), seen: Seen = [];
    const m = media(s, { spawn: standin(() => 'ok', seen), quickPorts: [free] });
    await m.addInstalls({ folder: s.added });
    expect(m.report().installs[0]!.managerPackage).toBe(false);
    const r = await m.quickStart({});
    expect(r.profile.profile).toMatchObject({ name: 'ComfyUI', port: free, memory: ['dynamic-vram', 'fast-disk', 'disable-pinned-memory'] });
    expect(r.profile.profile.manager).toBeUndefined();
    expect(seen[0]!.args).not.toContain('--enable-manager');
    await m.settled(r.profile.profile.id);
    // the package is read from the install's files each time it is listed, nothing run: once it is there, it is said
    write(path.join(s.root, 'python_embeded', 'Lib', 'site-packages', 'comfyui_manager', '__init__.py'), '# stand-in\n');
    expect(m.report().installs[0]!.managerPackage).toBe(true);
  });

  it('where the comfyui_manager package is looked for: the Python\'s own site-packages (a venv\'s beside Scripts) or main.py\'s folder, a plain __init__.py, never through a link', () => {
    const s = sandbox({ manager: false });
    const portable = { python: path.join(s.root, 'python_embeded', 'python.exe'), root: s.root, mainArg: 'ComfyUI\\main.py' };
    expect(hasManagerPackage(portable)).toBe(false);
    // a folder with no __init__.py is not the package (main.py refuses one whose __file__ is not its __init__.py)
    fs.mkdirSync(path.join(s.root, 'python_embeded', 'Lib', 'site-packages', 'comfyui_manager'), { recursive: true });
    expect(hasManagerPackage(portable)).toBe(false);
    write(path.join(s.root, 'ComfyUI', 'comfyui_manager', '__init__.py'), '');
    expect(hasManagerPackage(portable)).toBe(true);
    const manual = path.join(s.dir, 'Manual');
    write(path.join(manual, 'main.py'), '');
    const venv = { python: path.join(manual, 'venv', 'Scripts', 'python.exe'), root: manual, mainArg: 'main.py' };
    expect(hasManagerPackage(venv)).toBe(false);
    write(path.join(manual, 'venv', 'Lib', 'site-packages', 'comfyui_manager', '__init__.py'), '');
    expect(hasManagerPackage(venv)).toBe(true);
    // a link (a junction) where the package would be is not followed
    const linked = path.join(s.dir, 'Linked');
    write(path.join(linked, 'main.py'), '');
    fs.mkdirSync(path.join(linked, 'py', 'Lib', 'site-packages'), { recursive: true });
    fs.symlinkSync(path.join(manual, 'venv', 'Lib', 'site-packages', 'comfyui_manager'), path.join(linked, 'py', 'Lib', 'site-packages', 'comfyui_manager'), 'junction');
    expect(hasManagerPackage({ python: path.join(linked, 'py', 'python.exe'), root: linked, mainArg: 'main.py' })).toBe(false);
  });

  it('starts the saved profile asked for (else the first that can start); with every port of its list in use it makes none', async () => {
    const s = sandbox();
    const m = media(s, { quickPorts: [] });
    const inst = (await m.addInstalls({ folder: s.added })).added[0]!.install;
    await expect(m.quickStart({})).rejects.toThrow(/are all in use, so no profile was made/);
    const a = await m.createProfile({ name: 'A', install: inst.id, port: await freePort(), memory: [] });
    const b = await m.createProfile({ name: 'B', install: inst.id, port: await freePort(), memory: ['fast-disk'] });
    const r = await m.quickStart({ profile: b.profile.id });
    expect([r.created, r.profile.profile.id, r.profile.state]).toEqual([false, b.profile.id, 'starting']);
    await m.settled(b.profile.id);
    await m.stop(b.profile.id);
    expect((await m.quickStart({})).profile.profile.id).toBe(a.profile.id);
    await expect(m.quickStart({ profile: 'nope' })).rejects.toThrow('"profile" must be the id of a ComfyUI profile.');
    await expect(m.quickStart({ profile: 'f0f0f0f0' })).rejects.toThrow('There is no ComfyUI profile with that id.');
  });

  it('the route holds the page key, the approval token and the Origin, and is refused while paused', async () => {
    const s = sandbox(), h = testApp(), port = await freePort();
    h.ctx.localMedia = media(s, { dataDir: h.config.dataDir, pause: h.ctx.pause, quickPorts: [port] });
    const headers = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    await h.ctx.localMedia.addInstalls({ folder: s.added });
    expect((await call(h.app, 'POST', '/api/local-media/quick-start', {}, { ...headers, ...NO_PAGE_KEY })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/local-media/quick-start', {}, { origin: 'http://127.0.0.1:4871' })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/local-media/quick-start', {}, { 'x-agentic-os-approval': h.ctx.orchestration.approvalToken })).status).toBe(403);
    await h.ctx.pause.setLevel('hold', 'test');
    expect((await call(h.app, 'POST', '/api/local-media/quick-start', {}, headers)).json).toMatchObject({ code: 'PAUSED' });
    expect(h.ctx.localMedia.report().profiles).toEqual([]);
    await h.ctx.pause.setLevel('off', 'test');
    const r = await call(h.app, 'POST', '/api/local-media/quick-start', {}, headers);
    expect(r.json).toMatchObject({ created: true, profile: { state: 'starting', profile: { port } } });
    await h.ctx.localMedia.settled(r.json.profile.profile.id);
    expect(children).toHaveLength(1);
  });
});

describe('a restart ComfyUI-Manager asks for comes back to Lattice Aspect', () => {
  it('each start names the launcher\'s session; the Manager\'s restart starts it again with the same checks and command, and Stop then ends the new one', async () => {
    const s = sandbox(), port = await freePort(), seen: Seen = [];
    const m = media(s, { spawn: standin(() => 'ok', seen), guardEveryMs: 200, availableMemory: () => 40 * 1024 ** 3 });
    const inst = (await m.addInstalls({ folder: s.added })).added[0]!.install;
    const v = await m.createProfile({ name: 'ComfyUI AMD', install: inst.id, port, memory: ['dynamic-vram', 'fast-disk'], manager: true });
    const id = v.profile.id;
    await m.start(id);
    await m.settled(id);
    expect(seen[0]!.env.__COMFY_CLI_SESSION__).toBe(m.sessionOf(id));
    expect(m.get(id).lines!.join('\n')).toMatch(/session=set/);
    // the Manager's own restart route: it writes <session>.reboot and exits 0
    const asked = await fetch(`http://127.0.0.1:${port}/v2/manager/reboot`, { method: 'POST' });
    expect(asked.status).toBe(200);
    await until(() => seen.length === 2);
    await until(() => m.get(id).state === 'running');
    const again = m.get(id);
    expect(again).toMatchObject({ state: 'running', restarts: 1, url: `http://127.0.0.1:${port}` });
    expect(again.restarting).toBeUndefined();
    expect(seen[1]!.args).toEqual(seen[0]!.args);
    expect(seen[1]!.env.__COMFY_CLI_SESSION__).toBe(m.sessionOf(id));
    expect(fs.existsSync(`${m.sessionOf(id)}.reboot`)).toBe(false);
    expect(children[0]!.exitCode).toBe(0);
    expect(m.watching).toBe(true);
    expect((await m.stop(id)).state).toBe('stopped');
    await until(() => children[1]!.exitCode !== null || children[1]!.signalCode !== null);
    expect(seen).toHaveLength(2);
  }, 30_000);

  it('a restart asked for while it starts (the Manager after installing dependencies) is followed at most RESTART_MAX times', async () => {
    const s = sandbox(), seen: Seen = [];
    const m = media(s, { spawn: standin(() => 'reboot-at-start', seen) });
    const inst = (await m.addInstalls({ folder: s.added })).added[0]!.install;
    const v = await m.createProfile({ name: 'Loops', install: inst.id, port: await freePort(), memory: [] });
    await m.start(v.profile.id);
    await until(() => m.get(v.profile.id).state === 'failed', 20_000);
    expect(seen).toHaveLength(RESTART_MAX + 1);
    expect(m.get(v.profile.id).detail).toBe(`Loops asked to be started again, and Lattice Aspect did not: it asked ${RESTART_MAX} times since Start was pressed. Start it again when it should run.`);
  }, 30_000);

  it('a restart is refused, with the reason, when the files are no longer the ones recorded (ComfyUI updated itself)', async () => {
    const s = sandbox(), port = await freePort(), seen: Seen = [];
    const m = media(s, { spawn: standin(() => 'ok', seen) });
    const inst = (await m.addInstalls({ folder: s.added })).added[0]!.install;
    const v = await m.createProfile({ name: 'Updated', install: inst.id, port, memory: [] });
    await m.start(v.profile.id);
    await m.settled(v.profile.id);
    fs.appendFileSync(path.join(s.root, 'ComfyUI', 'main.py'), '# updated by the manager\n');
    await fetch(`http://127.0.0.1:${port}/v2/manager/reboot`, { method: 'POST' });
    await until(() => m.get(v.profile.id).state === 'failed');
    expect(m.get(v.profile.id).detail).toMatch(/^Updated asked to be started again, and Lattice Aspect did not: .*main\.py is not the file recorded when this install was added\. If you updated ComfyUI, press Read again/);
    expect(seen).toHaveLength(1);
  });

  it('Stop, the memory guard and quit are never followed by a restart, even with the file there', async () => {
    const s = sandbox(), port = await freePort(), seen: Seen = [], readings: number[] = [], GIB = 1024 ** 3;
    const m = media(s, { spawn: standin(() => 'ok', seen), availableMemory: () => readings.shift() ?? 40 * GIB });
    const inst = (await m.addInstalls({ folder: s.added })).added[0]!.install;
    const v = await m.createProfile({ name: 'Stops', install: inst.id, port, memory: [] });
    const id = v.profile.id, marker = () => `${m.sessionOf(id)}.reboot`;
    await m.start(id);
    await m.settled(id);
    fs.writeFileSync(marker(), '');
    expect((await m.stop(id)).state).toBe('stopped');
    await new Promise((r) => setTimeout(r, 600));
    expect([seen.length, m.get(id).state]).toEqual([1, 'stopped']);
    // the next Start removes the file before it runs anything
    await m.start(id);
    expect(fs.existsSync(marker())).toBe(false);
    await m.settled(id);
    // the memory guard
    fs.writeFileSync(marker(), '');
    readings.push(0.1 * GIB, 0.1 * GIB);
    await m.guardTick(); await m.guardTick();
    await new Promise((r) => setTimeout(r, 600));
    expect([seen.length, m.get(id).state, !!m.get(id).guardStop]).toEqual([2, 'failed', true]);
    // quit
    await m.start(id);
    await m.settled(id);
    fs.writeFileSync(marker(), '');
    expect(await m.shutdown()).toEqual({ ended: ['Stops'], unconfirmed: [] });
    await new Promise((r) => setTimeout(r, 600));
    expect(seen).toHaveLength(3);
  });
});

describe('the page policy: a browser tab may frame a page on 127.0.0.1', () => {
  it('the local listener\'s pages add frame-src for http://127.0.0.1 on any port and nothing else; the remote door keeps its own', async () => {
    const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'lme-client-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>x</title>');
    const local = new Hono();
    expect(serveClient(local, dir)).toBe(true);
    const page = await local.request('http://127.0.0.1:4871/');
    const csp = page.headers.get('content-security-policy')!;
    expect(csp).toBe(LOCAL_PAGE_CSP);
    expect(csp.endsWith("; frame-src 'self' http://127.0.0.1:*")).toBe(true);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("connect-src 'self';");
    expect(csp.match(/frame-src/g)).toHaveLength(1);
    // the door's pages build their policy from the one before (their own wss:// host added): no frame-src
    const door = new Hono();
    serveClient(door, dir, { door: true, csp: () => LOCAL_PAGE_CSP.replace("; frame-src 'self' http://127.0.0.1:*", '') });
    expect((await door.request('http://127.0.0.1:4873/')).headers.get('content-security-policy')).not.toContain('frame-src');
    const src = fs.readFileSync(path.join(here, '..', 'app.ts'), 'utf8');
    expect(src).toMatch(/serveClient\(app, clientDir, \{ door: true, csp: \(c\) => PAGE_CSP\.replace\(/);
  });
});
