import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, call, NO_PAGE_KEY } from './helpers.js';
import { findComfyInstalls, parseSystemFacts, DESKTOP_WHY_NOT, MANUAL_WHY_NOT, type SystemFacts } from '../local-media/find.js';
import { LocalMedia } from '../local-media/service.js';
import { findInstalls } from '../local-media/comfyui.js';
import { cardFromNames, isBackupPath, mainFromCommandLine, mainOffer, orderCandidates, shortPath, type ComfyCandidate } from '../../shared/local-media-find.js';

/**
 * Finding ComfyUI on this PC (2026-11-23). Every tree here is a folder this test writes under the temp folder, given to
 * the scan as its roots; the process list, the drives, the clock and Comfy Desktop's folders are injected. The real drives,
 * the real process list and the real %APPDATA% are never looked at.
 */

const dirs: string[] = [], services: LocalMedia[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.shutdown().catch(() => undefined);
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* left for the OS */ } }
});
const tmp = () => { const d = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'find-')); dirs.push(d); return d; };
const write = (file: string, text = '') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
/** A portable build: python_embeded\python.exe beside ComfyUI\main.py, its version, its start script and a log. */
function portable(root: string, o: { version?: string; bat?: string; logAt?: Date } = {}) {
  write(path.join(root, 'python_embeded', 'python.exe'), 'not a real python');
  write(path.join(root, 'ComfyUI', 'main.py'), '# stand-in');
  fs.mkdirSync(path.join(root, 'ComfyUI', 'comfy'), { recursive: true });
  write(path.join(root, 'ComfyUI', 'comfyui_version.py'), `__version__ = "${o.version ?? '0.42.1'}"\n`);
  if (o.bat !== '') write(path.join(root, o.bat ?? 'run_amd_gpu.bat'), 'pause');
  if (o.logAt) { const log = path.join(root, 'ComfyUI', 'user', 'comfyui.log'); write(log, 'log'); fs.utimesSync(log, o.logAt, o.logAt); }
  return root;
}
function manual(root: string, venv?: 'venv' | '.venv') {
  write(path.join(root, 'main.py'), '# stand-in');
  fs.mkdirSync(path.join(root, 'comfy'), { recursive: true });
  if (venv) write(path.join(root, venv, 'Scripts', 'python.exe'), 'not a real python');
  return root;
}
const junction = (link: string, target: string) => { fs.mkdirSync(path.dirname(link), { recursive: true }); fs.symlinkSync(target, link, 'junction'); };
const scan = (root: string, more: Parameters<typeof findComfyInstalls>[0] extends infer O ? Partial<O> : never = {}) => findComfyInstalls({ dataDir: path.join(root, '..', `data-${path.basename(root)}`), roots: [{ path: root, depth: 4 }], ...more });
const roots = (r: Awaited<ReturnType<typeof scan>>) => r.candidates.map(c => c.root);

describe('the scan, folders by name', () => {
  it('finds the owner\'s layout two levels inside a folder named like ComfyUI, with its version, card build, log and why', async () => {
    const d = tmp(), when = new Date('2026-11-22T20:00:00Z');
    const root = portable(path.join(d, 'Local AI', 'Comfy AMD', 'ComfyUI_windows_portable_amd', 'ComfyUI_windows_portable'), { logAt: when });
    const r = await scan(d);
    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0]).toMatchObject({ root, kind: 'portable', version: '0.42.1', card: 'amd', running: false, backup: false, usable: true, sources: ['folder'], logAt: when.toISOString() });
    expect(r.candidates[0]!.why).toEqual([`a folder named "Comfy AMD" in ${path.join(d, 'Local AI')}`]);
    expect(r.listed).toBeGreaterThan(0);
    expect(r.stopped).toBeUndefined();
    // the same rule as the Add a folder form's look
    expect(findInstalls(path.join(d, 'Local AI', 'Comfy AMD', 'ComfyUI_windows_portable_amd')).found[0]!.root).toBe(root);
  });

  it('looks down to the stated depth, and two levels inside a hit but not three', async () => {
    const d = tmp();
    portable(path.join(d, 'a', 'b', 'c', 'ComfyUI_portable_4'), { bat: 'run_nvidia_gpu.bat' }); // a hit at depth 4
    portable(path.join(d, 'a', 'b', 'c', 'd', 'ComfyUI_portable_5')); // depth 5: past the limit
    portable(path.join(d, 'x', 'comfy-things', 'one', 'two', 'inner')); // three levels inside the hit
    portable(path.join(d, 'x', 'comfy-things', 'one', 'ok')); // two levels inside
    const r = await scan(d);
    expect(roots(r).sort()).toEqual([path.join(d, 'a', 'b', 'c', 'ComfyUI_portable_4'), path.join(d, 'x', 'comfy-things', 'one', 'ok')].sort());
    expect(r.candidates.find(c => c.root.endsWith('ComfyUI_portable_4'))!.card).toBe('nvidia');
    expect((await scan(d, { roots: [{ path: d, depth: 3 }] })).candidates.map(c => c.root)).toEqual([path.join(d, 'x', 'comfy-things', 'one', 'ok')]);
  });

  it('never follows a link or a junction, and skips dot, $, node_modules, Windows\' own and the refused folders', async () => {
    const d = tmp(), elsewhere = tmp();
    const real = portable(path.join(elsewhere, 'ComfyUI_windows_portable'));
    junction(path.join(d, 'ComfyLink'), path.dirname(real));
    junction(path.join(d, 'stuff', 'linked'), elsewhere);
    portable(path.join(d, 'node_modules', 'comfy', 'p'));
    portable(path.join(d, '.git', 'comfy', 'p'));
    portable(path.join(d, '$Recycle.Bin', 'comfy', 'p'));
    portable(path.join(d, 'Windows', 'comfy', 'p'));
    portable(path.join(d, 'Program Files', 'comfy', 'p'));
    portable(path.join(d, 'System Volume Information', 'comfy', 'p'));
    const data = path.join(d, 'appdata');
    portable(path.join(data, 'comfy', 'p'));
    const repo = path.join(d, 'checkout');
    portable(path.join(repo, 'fixtures', 'comfy', 'p'));
    const kept = portable(path.join(d, 'tools', 'ComfyUI', 'p'));
    const r = await findComfyInstalls({ dataDir: data, repoRoot: repo, roots: [{ path: d, depth: 4 }] });
    expect(roots(r)).toEqual([kept]);
  });

  it('lists one install found twice once, and orders running, then most recently used, then a backup copy last', async () => {
    const d = tmp();
    const old = portable(path.join(d, 'Comfy old', 'p'), { logAt: new Date('2026-10-01T00:00:00Z') });
    const recent = portable(path.join(d, 'Comfy new', 'p'), { logAt: new Date('2026-11-20T00:00:00Z') });
    const none = portable(path.join(d, 'Comfy never', 'p'));
    const running = portable(path.join(d, 'Comfy running', 'p'));
    const backup = portable(path.join(d, 'F-Drive-Backup', 'Local AI', 'Comfy AMD', 'p'), { logAt: new Date('2026-11-22T00:00:00Z') });
    const system: SystemFacts = { drives: [], folders: {}, processes: [{ pid: 4242, exe: path.join(running, 'python_embeded', 'python.exe'), cmd: `"${path.join(running, 'python_embeded', 'python.exe')}" -s ComfyUI\\main.py --windows-standalone-build --port 8190` }] };
    // the same tree given twice as roots: still one candidate each
    const r = await findComfyInstalls({ dataDir: path.join(d, 'data'), roots: [{ path: d, depth: 4 }, { path: d, depth: 4 }], system: async () => system });
    expect(roots(r)).toEqual([running, recent, old, none, backup]);
    expect(r.candidates[0]).toMatchObject({ running: true, pid: 4242, sources: ['running', 'folder'] });
    expect(r.candidates[0]!.why).toEqual(['running now (PID 4242)', `a folder named "Comfy running" in ${d}`]);
    expect(r.candidates[4]).toMatchObject({ backup: true });
    expect(mainOffer(r)!.root).toBe(running);
  });

  it('never preselects a backup copy, even when it is the only one', async () => {
    const d = tmp();
    portable(path.join(d, 'Backups', 'ComfyUI', 'p'));
    const r = await scan(d);
    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0]!.backup).toBe(true);
    expect(mainOffer(r)).toBeUndefined();
  });

  it('ends within its time limit, by the clock and by a slow listing, and within its count of folders', async () => {
    const d = tmp();
    for (let i = 0; i < 30; i++) fs.mkdirSync(path.join(d, `f${i}`, 'g'), { recursive: true });
    portable(path.join(d, 'f29', 'g', 'ComfyUI'));
    let t = 0;
    const jumping = await scan(d, { now: () => (t += 2_000), limits: { timeMs: 3_000 } });
    expect(jumping.stopped).toBe('time');
    expect(jumping.notes.join(' ')).toMatch(/stopped at its 3-second limit/);
    const started = Date.now();
    const slow = await scan(d, { limits: { timeMs: 300 }, readdir: async (dir) => { await new Promise(r => setTimeout(r, 120)); return fs.promises.readdir(dir, { withFileTypes: true }); } });
    expect(slow.stopped).toBe('time');
    expect(Date.now() - started).toBeLessThan(1_500);
    const few = await scan(d, { limits: { maxDirs: 5 } });
    expect(few.stopped).toBe('count');
    expect(few.listed).toBeLessThanOrEqual(5);
    expect(few.notes.join(' ')).toMatch(/after listing 5 folders/);
    expect((await scan(d)).candidates).toHaveLength(1);
  });

  it('a manual install is offered with the Python beside it, and listed without one', async () => {
    const d = tmp();
    const withVenv = manual(path.join(d, 'ComfyUI-git'), '.venv');
    const without = manual(path.join(d, 'comfy-bare'));
    const r = await scan(d);
    expect(r.candidates.find(c => c.root === withVenv)).toMatchObject({ kind: 'manual', python: path.join(withVenv, '.venv', 'Scripts', 'python.exe'), usable: true });
    expect(r.candidates.find(c => c.root === without)).toMatchObject({ kind: 'manual', usable: false, whyNot: MANUAL_WHY_NOT });
  });
});

describe('the scan, a ComfyUI running now and Comfy Desktop', () => {
  it('takes the install\'s folder from a running ComfyUI\'s command line, relative or by its full path', () => {
    expect(mainFromCommandLine('"F:\\Local AI\\Comfy AMD\\p\\python_embeded\\python.exe" -s ComfyUI\\main.py --windows-standalone-build', 'F:\\Local AI\\Comfy AMD\\p\\python_embeded\\python.exe')).toBe('F:\\Local AI\\Comfy AMD\\p\\ComfyUI\\main.py');
    expect(mainFromCommandLine('D:\\ComfyUI\\venv\\Scripts\\python.exe D:\\Tools\\ComfyUI\\main.py --listen 127.0.0.1')).toBe('D:\\Tools\\ComfyUI\\main.py');
    expect(mainFromCommandLine('python.exe "C:\\Users\\x\\AppData\\Local\\Programs\\ComfyUI\\resources\\ComfyUI\\main.py" --base-directory D:\\x')).toBe('C:\\Users\\x\\AppData\\Local\\Programs\\ComfyUI\\resources\\ComfyUI\\main.py');
    expect(mainFromCommandLine('C:/py/python.exe C:/stuff/ComfyUI/main.py')).toBe('C:\\stuff\\ComfyUI\\main.py');
    // relative to an unknown folder: not told
    expect(mainFromCommandLine('python ComfyUI\\main.py', null)).toBeUndefined();
    expect(mainFromCommandLine('node server.js --name ComfyUI', null)).toBeUndefined();
  });

  it('marks a running manual install with the Python that runs it', async () => {
    const d = tmp();
    const root = manual(path.join(d, 'elsewhere', 'ComfyUI'));
    const py = path.join(d, 'envs', 'comfy', 'Scripts', 'python.exe');
    write(py, 'py');
    const r = await findComfyInstalls({ dataDir: path.join(d, 'data'), roots: [], system: async () => ({ drives: [], folders: {}, processes: [{ pid: 7, exe: py, cmd: `${py} ${path.join(root, 'main.py')} --port 8188` }] }) });
    expect(r.candidates).toEqual([expect.objectContaining({ root, kind: 'manual', python: py, running: true, pid: 7, usable: true })]);
  });

  it('lists Comfy Desktop from its own settings and folders, and does not offer it', async () => {
    const d = tmp(), appData = path.join(d, 'Roaming'), local = path.join(d, 'Local'), base = path.join(d, 'Documents', 'ComfyUI');
    const app = manual(path.join(local, 'Programs', 'ComfyUI', 'resources', 'ComfyUI'));
    write(path.join(app, 'comfyui_version.py'), '__version__ = "0.44.0"\n');
    write(path.join(appData, 'ComfyUI', 'config.json'), JSON.stringify({ basePath: base, installState: 'installed' }));
    write(path.join(base, '.venv', 'Scripts', 'python.exe'), 'py');
    const log = path.join(appData, 'ComfyUI', 'logs', 'comfyui_2026-11-20.log');
    write(log, 'log');
    const r = await findComfyInstalls({ dataDir: path.join(d, 'data'), roots: [], env: { ...process.env, APPDATA: appData, LOCALAPPDATA: local } });
    expect(r.candidates).toEqual([expect.objectContaining({ root: app, kind: 'manual', version: '0.44.0', python: path.join(base, '.venv', 'Scripts', 'python.exe'), sources: ['desktop'], usable: false, whyNot: DESKTOP_WHY_NOT })]);
    expect(r.candidates[0]!.why[0]).toContain(`its base path ${base}`);
    expect(r.candidates[0]!.logAt).toBeTruthy();
    expect(mainOffer(r)).toBeUndefined();
  });

  it('reads the process listing\'s answer as data, field by field', () => {
    expect(parseSystemFacts('{"processes":{"pid":5,"exe":null,"cmd":"x ComfyUI\\\\main.py"},"drives":[{"name":"C:\\\\","type":"Fixed"},{"name":"Z:\\\\","type":"Network"}],"folders":{"documents":"C:\\\\Users\\\\a\\\\Documents","desktop":null,"downloads":"D:\\\\dl"}}')).toEqual({
      processes: [{ pid: 5, exe: null, cmd: 'x ComfyUI\\main.py' }], drives: [{ name: 'C:\\', type: 'Fixed' }, { name: 'Z:\\', type: 'Network' }], folders: { documents: 'C:\\Users\\a\\Documents', desktop: null, downloads: 'D:\\dl' },
    });
    expect(parseSystemFacts('not json')).toBeNull();
    expect(parseSystemFacts('{"processes":[{"pid":"x","cmd":"y"}],"drives":[]}')!.processes).toEqual([]);
  });
});

describe('the words and the order', () => {
  it('tells the card build from the start scripts, a backup by a folder\'s name, and cuts a long path in its middle', () => {
    expect(cardFromNames(['run_amd_gpu.bat', 'README_VERY_IMPORTANT.txt'])).toBe('amd');
    expect(cardFromNames(['run_nvidia_gpu.bat', 'run_cpu.bat'])).toBe('nvidia');
    expect(cardFromNames(['run_cpu.bat'])).toBe('cpu');
    expect(cardFromNames(['main.py'])).toBeUndefined();
    expect(isBackupPath('E:\\F-Drive-Backup\\Local AI\\Comfy AMD')).toBe(true);
    expect(isBackupPath('D:\\backups\\x')).toBe(true);
    expect(isBackupPath('F:\\Local AI\\Comfy AMD')).toBe(false);
    expect(shortPath('F:\\Local AI\\Comfy AMD\\ComfyUI_windows_portable_amd\\ComfyUI_windows_portable', 56)).toBe('F:\\Local AI\\Comfy AMD\\…\\ComfyUI_windows_portable');
  });

  it('puts installs already added after those that can be added', () => {
    const c = (root: string, more: Partial<ComfyCandidate> = {}): ComfyCandidate => ({ root, kind: 'portable', running: false, backup: false, why: [], sources: ['folder'], usable: true, ...more });
    expect(orderCandidates([c('a', { added: true, running: true }), c('b'), c('c', { backup: true }), c('d', { logAt: '2026-11-01T00:00:00Z' })]).map(x => x.root)).toEqual(['d', 'b', 'a', 'c']);
  });
});

describe('the service and its routes', () => {
  it('keeps the scan for the session, marks what was added since, and Use this one is the form\'s own add', async () => {
    const d = tmp(), data = path.join(d, 'data');
    const root = portable(path.join(d, 'drive', 'Local AI', 'Comfy AMD', 'ComfyUI_windows_portable_amd', 'ComfyUI_windows_portable'));
    const m = new LocalMedia({ dataDir: data, find: { roots: [{ path: path.join(d, 'drive'), depth: 4 }] } });
    services.push(m);
    expect(m.finder().find.state).toBe('never');
    const found = await m.scan();
    expect(found.state).toBe('done');
    expect(found.candidates.map(c => c.root)).toEqual([root]);
    // Use this one sends the folder found to the form's own add: the same checks and the same record as typing it there
    const used = (await m.addInstalls({ folder: found.candidates[0]!.root })).added[0]!.install;
    const other = new LocalMedia({ dataDir: path.join(d, 'data2') });
    services.push(other);
    const typed = (await other.addInstalls({ folder: root })).added[0]!.install;
    expect({ ...used, id: '', readAt: '' }).toEqual({ ...typed, id: '', readAt: '' });
    expect(m.finder().find.candidates[0]).toMatchObject({ root, added: true });
  });

  it('GET /find reads only; POST /find and the install routes hold the page key, the approval token and the Origin', async () => {
    const h = testApp({ modulesOn: ['local-media', 'local-models'] });
    const headers = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    expect((await call(h.app, 'GET', '/api/local-media/find', undefined, NO_PAGE_KEY)).status).toBe(403);
    const got = await call(h.app, 'GET', '/api/local-media/find');
    expect(got.status).toBe(200);
    expect(got.json.find.state).toBe('never');
    expect(got.json.install).toMatchObject({ plan: null, install: null, checking: false });
    for (const [p, body] of [['/api/local-media/find', {}], ['/api/local-media/comfy-install/check', {}], ['/api/local-media/comfy-install/start', { tag: 'v0.46.0' }], ['/api/local-media/comfy-install/cancel', {}]] as const) {
      expect((await call(h.app, 'POST', p, body, { ...headers, ...NO_PAGE_KEY })).status, p).toBe(403);
      expect((await call(h.app, 'POST', p, body, { origin: headers.origin })).status, p).toBe(403);
      expect((await call(h.app, 'POST', p, body, { 'x-agentic-os-approval': headers['x-agentic-os-approval'] })).status, p).toBe(403);
    }
    // a service that is not the real one looks through nothing and lists no process
    const scanned = await call(h.app, 'POST', '/api/local-media/find', {}, headers);
    expect(scanned.status).toBe(200);
    expect(scanned.json.find).toMatchObject({ state: 'done', candidates: [], listed: 0 });
  });
});
