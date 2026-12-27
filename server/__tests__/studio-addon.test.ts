import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ModelLibrary } from '../local/models.js';
import { HubAuth } from '../local/hf-auth.js';
import { defaultUnpackRun } from '../local/engines.js';
import type { UnpackRun } from '../local/unpack.js';
import { LocalMedia } from '../local-media/service.js';
import { addonHere, pipArgs, placeAddon } from '../local-media/addon.js';
import { findInstalls } from '../local-media/comfyui.js';
import { ADDON_HOST, RECIPES, recipeProblems, type Recipe, type RecipeAddon } from '../../shared/local-media-recipes.js';
import { Z_IMAGE_TURBO as Z } from '../../shared/local-media-recipe-zimage.js';
import { KANDINSKY_6_LITE_T2V as K6 } from '../../shared/local-media-recipe-kandinsky.js';
import { LTX_25_T2V as LTX25 } from '../../shared/local-media-recipe-ltx25.js';
import { fetchButtonText, fetchesElsewhere } from '../../shared/local-media-fetch.js';
import type { ComfyInstall } from '../../shared/local-media.js';

/**
 * The add-on a recipe's nodes come from, put in place by the same press as its files, and the files a publisher gives only to a
 * signed-in account (the owner, 2026-12-26). Stand-ins only:
 * ComfyUI is fixtures/fake-comfyui.cjs, which has the add-on's node only when its folder was there as it started, as ComfyUI does;
 * Hugging Face and the Comfy Registry's file host are HTTP servers on 127.0.0.1; ComfyUI's Python is a function that notes how it
 * was called; the zip is a real one, unpacked by Windows' own tar.
 */

const here = path.dirname(fileURLToPath(import.meta.url)), COMFY = path.join(here, 'fixtures', 'fake-comfyui.cjs');
const TAR = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
const GIB = 1024 ** 3, children: ChildProcess[] = [], cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } }
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) { try { c.kill(); } catch { /* gone */ } }
});
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const write = (file: string, text: string | Buffer = '') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const tmp = () => { const d = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'lsa-')); cleanup.push(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 })); return d; };
const freePort = async () => { const s = net.createServer(); await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); const p = (s.address() as net.AddressInfo).port; await new Promise<void>((r) => s.close(() => r())); return p; };
async function until<T>(what: string, fn: () => T | undefined | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 40)); }
}
async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
  return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
}

/** A portable ComfyUI as its files look, with a custom_nodes folder. */
function comfy() {
  const dir = tmp(), root = path.join(dir, 'ComfyUI_windows_portable'), main = path.join(root, 'ComfyUI');
  write(path.join(root, 'python_embeded', 'python.exe'), 'not a real python');
  write(path.join(main, 'main.py'), '# stand-in main.py\n');
  write(path.join(main, 'comfyui_version.py'), '__version__ = "0.46.0"\n');
  for (const f of ['comfy', 'custom_nodes', 'models/vae']) fs.mkdirSync(path.join(main, f), { recursive: true });
  return { dir, data: path.join(dir, 'data'), root, models: path.join(main, 'models'), nodes: path.join(main, 'custom_nodes') };
}
/** A zip as the Registry gives one: the add-on's files at its top. */
function zipped(files: Record<string, string>): Buffer {
  const d = tmp(), src = path.join(d, 'src'), out = path.join(d, 'node.zip');
  for (const [n, t] of Object.entries(files)) write(path.join(src, n), t);
  execFileSync(TAR, ['-a', '-c', '-f', out, '-C', src, ...fs.readdirSync(src)], { windowsHide: true, timeout: 20_000 });
  return fs.readFileSync(out);
}
const NODE = zippedOnce({ '__init__.py': 'NODE_CLASS_MAPPINGS = {}\n', 'pyproject.toml': '[project]\nname = "tiny-nodes"\n', 'nodes/loader.py': 'x = 1\n' });
function zippedOnce(files: Record<string, string>) { let b: Buffer | undefined; return () => (b ??= zipped(files)); }

const COMMIT = 'a'.repeat(40), REPO = 'test-org/tiny-video';
const VAE = Buffer.alloc(90_000, 5), VOCODER = Buffer.alloc(40_000, 6);
const addonOf = (zip: Buffer): RecipeAddon => ({
  id: 'tiny-nodes', name: 'Tiny nodes', version: '1.0.0', publisher: 'test-org', licence: 'MIT License', url: 'https://registry.comfy.org/publishers/test-org/nodes/tiny-nodes',
  zip: { url: `https://${ADDON_HOST}/test-org/tiny-nodes/1.0.0/node.zip`, bytes: zip.length, sha256: sha(zip) }, node: 'TinyNode', packages: ['einops>=0.8.0', 'loguru>=0.7.0'], packagesBytes: 1000,
});
const recipeOf = (zip: Buffer, over: Partial<Recipe> = {}): Recipe => ({
  ...Z, id: 'tiny-video', name: 'Tiny Video · text to video', model: 'Tiny Video', kind: 'video', addons: [addonOf(zip)],
  files: [
    { ...Z.files[2]!, name: 'tiny_vae.safetensors', folder: 'vae', bytes: VAE.length, sha256: sha(VAE), source: { repo: REPO, commit: COMMIT, path: 'vae/tiny_vae.safetensors' } },
    { ...Z.files[2]!, name: 'vocoder.pt', folder: 'audio_vae', sub: 'tiny_vocoder', role: 'the vocoder', bytes: VOCODER.length, sha256: sha(VOCODER), source: { repo: REPO, commit: COMMIT, path: 'vocoder.pt' } },
  ],
  ...over,
});

/** Hugging Face and the Registry's file host on one server: the list at a commit, the files, and the zip. */
async function hosts(zip: Buffer, o: { gated?: boolean; token?: string } = {}) {
  const seen: Array<{ url: string; auth?: string }> = [], bodies: Record<string, Buffer> = { 'vae/tiny_vae.safetensors': VAE, 'vocoder.pt': VOCODER };
  const base = await serve((req, res) => {
    const url = req.url ?? '/', auth = req.headers.authorization;
    seen.push({ url, ...(auth ? { auth } : {}) });
    if (url.startsWith('/api/models/')) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ sha: COMMIT, gated: o.gated ? 'auto' : false, siblings: Object.entries(bodies).map(([rfilename, b]) => ({ rfilename, size: b.length, lfs: { sha256: sha(b), size: b.length } })) }));
    if (url === '/api/whoami-v2') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name: 'someone', auth: { accessToken: { role: 'read' } } }));
    if (url === '/test-org/tiny-nodes/1.0.0/node.zip') return void res.writeHead(200, { 'content-length': String(zip.length) }).end(zip);
    const b = bodies[url.split(`/resolve/${COMMIT}/`)[1] ?? ''];
    if (!b) return void res.writeHead(404).end();
    if (o.gated && auth !== `Bearer ${o.token}`) return void res.writeHead(auth ? 403 : 401).end();
    res.writeHead(200, { 'content-length': String(b.length), 'x-linked-etag': `"${sha(b)}"` }).end(b);
  });
  return { base, seen };
}

/** ComfyUI's Python as a function: what it was asked, what pip was held to, and how pip ends. */
function python(pip: Partial<Awaited<ReturnType<UnpackRun>>> = {}) {
  const calls: string[][] = [], held: string[] = [];
  const run: UnpackRun = async (file, args, ms, signal) => {
    if (path.basename(file).toLowerCase() === 'tar.exe') return defaultUnpackRun(file, args, ms, signal);
    calls.push(args);
    const ok = { ok: true, code: 0, stdout: '', stderr: '', timedOut: false } as Awaited<ReturnType<UnpackRun>>;
    if (args.includes('-c')) return { ...ok, stdout: 'torch==2.14.1+cu130\r\nnumpy==2.5.4\r\nsomething else\r\n' };
    held.push(fs.readFileSync(args[args.indexOf('--constraint') + 1]!, 'utf8'));
    return { ...ok, ...pip };
  };
  return { run, calls, held };
}

async function setup(recipe: Recipe, h: { base: string }, o: { py?: ReturnType<typeof python>; auth?: HubAuth } = {}) {
  const s = comfy(), py = o.py ?? python(), drive = async () => ({ freeBytes: 500 * GIB, totalBytes: 1000 * GIB }), starts: number[] = [];
  const lib = new ModelLibrary({ dataDir: s.data, drive, allowLoopbackHttp: true, idleMs: 5_000, headersMs: 5_000, hubBase: h.base, ...(o.auth ? { hubAuth: o.auth } : {}) });
  cleanup.push(() => lib.shutdown());
  const spawn = (_command: string, args: string[], options: SpawnOptions) => {
    starts.push(Date.now());
    const c = nodeSpawn(process.execPath, [COMFY, ...args], { ...options, env: { ...options.env, STANDIN_MODE: 'ok', STANDIN_LIFE_MS: '40000', STANDIN_MODELS: '{}', STANDIN_ADDON: 'tiny-nodes:TinyNode' } });
    children.push(c);
    return c;
  };
  const m = new LocalMedia({ dataDir: s.data, spawn, pollMs: 100, graceMs: 500, guardEveryMs: 60_000, followEveryMs: 50, commandLineOf: async () => null, quickPorts: [await freePort()], library: () => lib, fetch: { hubBase: h.base, addonBase: h.base, hosts: ['127.0.0.1'], drive, run: py.run } });
  cleanup.push(() => m.shutdown());
  m.studio.recipes = () => [recipe];
  await m.addInstalls({ folder: s.root });
  const view = () => m.studio.report().recipes[0]!;
  const start = async () => { await m.quickStart({}); await until('ComfyUI to list its files', () => m.studio.report().comfy.state === 'running' && ['missing', 'ready'].includes(view().readiness)); };
  return { s, m, py, starts, view, start };
}
const install = (root: string) => findInstalls(root).found[0] as unknown as ComfyInstall;

describe('one press puts the add-on in place too', () => {
  it('with ComfyUI running: the zip checked, ComfyUI stopped, unpacked, its packages added with torch and numpy held, ComfyUI started again, then the files; ready by itself', async () => {
    const zip = NODE(), h = await hosts(zip), { s, m, py, starts, view, start } = await setup(recipeOf(zip), h);
    await start();
    // the card says all of it before the press
    expect(view()).toMatchObject({ readiness: 'missing', addons: ['tiny-nodes'], missing: ['tiny_vae.safetensors', 'vocoder.pt'] });
    expect(view().fetch).toMatchObject({ fetchCount: 2, fetchBytes: VAE.length + VOCODER.length + zip.length + 1000, addons: [{ id: 'tiny-nodes', name: 'Tiny nodes', version: '1.0.0', licence: 'MIT License', dir: path.join(s.nodes, 'tiny-nodes') }], restarts: expect.stringContaining('started again') });
    expect(fetchButtonText(view().fetch!)).toMatch(/add-on/);
    await expect(m.studio.create({ recipe: 'tiny-video', values: { prompt: 'x', shape: 'wide', size: 'draft', seed: 1 } })).rejects.toThrow(/does not have the add-on Tiny nodes, which Tiny Video needs: Download on its card adds it/);

    await m.fetcher.start({ recipe: 'tiny-video' });
    await m.fetcher.settled();
    expect(m.fetcher.view()).toMatchObject({ state: 'done', addons: [{ id: 'tiny-nodes', state: 'done' }], files: [{ state: 'done', verified: true }, { state: 'done', verified: true }], detail: expect.stringMatching(/^Tiny nodes is in place in ComfyUI\. All 2 files downloaded and verified\.$/) });
    expect(fs.readdirSync(s.nodes)).toEqual(['tiny-nodes']); // no zip, no work folder
    expect(fs.readFileSync(path.join(s.nodes, 'tiny-nodes', 'nodes', 'loader.py'), 'utf8')).toBe('x = 1\n');
    expect(fs.readFileSync(path.join(s.models, 'audio_vae', 'tiny_vocoder', 'vocoder.pt')).equals(VOCODER)).toBe(true);
    // the one pip run, held to what ComfyUI runs on; a line that is no version is not passed on
    expect(py.calls.filter((c) => c.includes('pip'))).toHaveLength(1);
    expect(py.calls.at(-1)!.slice(-2)).toEqual(['einops>=0.8.0', 'loguru>=0.7.0']);
    expect(py.held).toEqual(['torch==2.14.1+cu130\nnumpy==2.5.4']);
    // stopped once and started once, and ready from ComfyUI's own answer
    expect(starts).toHaveLength(2);
    await until('the recipe to turn ready', () => view().readiness === 'ready' && m.studio.report().comfy.state === 'running');
    expect(view().fetch).toBeUndefined();
  }, 60_000);

  it('before ComfyUI has ever run: put in place without starting it', async () => {
    const zip = NODE(), { s, m, starts, view } = await setup(recipeOf(zip), await hosts(zip));
    expect(view().fetch!.addons).toHaveLength(1);
    expect(view().fetch!.restarts).toBeUndefined();
    await m.fetcher.start({ recipe: 'tiny-video' });
    await m.fetcher.settled();
    expect([m.fetcher.view()!.state, fs.existsSync(path.join(s.nodes, 'tiny-nodes', '__init__.py')), starts.length, view().here]).toEqual(['done', true, 0, 'verified']);
  }, 40_000);

  it('pip cannot add what it needs: nothing left for ComfyUI to load, no model file downloaded, ComfyUI running again, and pip\'s own words', async () => {
    const zip = NODE(), h = await hosts(zip), py = python({ ok: false, code: 1, stderr: 'ERROR: Cannot install einops because of conflicts\n' });
    const { s, m, starts, start } = await setup(recipeOf(zip), h, { py });
    await start();
    await m.fetcher.start({ recipe: 'tiny-video' });
    await m.fetcher.settled();
    expect(m.fetcher.view()).toMatchObject({ state: 'failed', addons: [{ state: 'failed' }], files: [{ state: 'waiting' }, { state: 'waiting' }], detail: 'What Tiny nodes needs could not be added to ComfyUI\'s Python: Cannot install einops because of conflicts' });
    expect(fs.readdirSync(s.nodes)).toEqual([]);
    expect(h.seen.some((x) => x.url.includes('/resolve/'))).toBe(false);
    expect([starts.length, m.studio.report().comfy.state]).toEqual([2, 'running']);
  }, 60_000);

  it('a zip that is not the one the recipe names is refused before ComfyUI is stopped', async () => {
    const zip = NODE(), { s, m, py, starts, start } = await setup(recipeOf(zip), await hosts(zipped({ '__init__.py': 'something else\n' })));
    await start();
    await m.fetcher.start({ recipe: 'tiny-video' });
    await m.fetcher.settled();
    expect(m.fetcher.view()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/^The add-on Tiny nodes: /) });
    expect([fs.readdirSync(s.nodes), py.calls, starts.length]).toEqual([[], [], 1]);
  }, 60_000);
});

describe('what an add-on may not do', () => {
  const place = (root: string, addon: RecipeAddon, zip: string | undefined, py = python()) => placeAddon({ install: install(root), addon, ...(zip ? { zip } : {}), run: py.run, tar: () => TAR, drive: async () => ({ freeBytes: 100 * GIB, totalBytes: 100 * GIB }), reserve: 0, job: { signal: new AbortController().signal, stopped: () => undefined }, say: () => undefined });

  it('a folder that is there is never written to: only its packages are added; one that is not the add-on is refused', async () => {
    const s = comfy(), a = addonOf(NODE()), py = python();
    write(path.join(s.nodes, 'tiny-nodes', '__init__.py'), 'the person\'s own copy');
    await place(s.root, a, undefined, py);
    expect([fs.readFileSync(path.join(s.nodes, 'tiny-nodes', '__init__.py'), 'utf8'), py.calls.length]).toEqual(['the person\'s own copy', 2]);
    const t = comfy();
    write(path.join(t.nodes, 'tiny-nodes', 'notes.txt'), 'something else');
    await expect(place(t.root, a, undefined)).rejects.toThrow(/is there and is not the add-on Tiny nodes\. Lattice Aspect does not write into it/);
    expect(fs.readdirSync(path.join(t.nodes, 'tiny-nodes'))).toEqual(['notes.txt']);
  });

  it('a zip with no add-on at its top leaves nothing behind', async () => {
    const s = comfy(), file = path.join(s.dir, 'node.zip');
    fs.writeFileSync(file, zipped({ 'inner/__init__.py': '' }));
    await expect(place(s.root, addonOf(NODE()), file)).rejects.toThrow(/has no __init__\.py at its top, so it is not a ComfyUI add-on/);
    expect([fs.readdirSync(s.nodes), addonHere(install(s.root), { id: 'tiny-nodes' })]).toEqual([[], false]);
  });

  it('pip: ready-made packages from pypi.org only, no configuration of the person\'s read, every option before the packages', () => {
    const args = pipArgs(['einops>=0.8.0'], 'C:\\hold.txt');
    for (const [k, v] of [['--only-binary', ':all:'], ['--index-url', 'https://pypi.org/simple'], ['--constraint', 'C:\\hold.txt']]) expect(args[args.indexOf(k!) + 1]).toBe(v);
    expect([args.includes('--isolated'), args.slice(0, 1), args.at(-1)]).toEqual([true, ['-I'], 'einops>=0.8.0']);
    // a recipe cannot name another host, another version's zip, or a package that reads as an option
    const a = K6.addons![0]!, bad = (over: Partial<RecipeAddon>) => recipeProblems({ ...K6, addons: [{ ...a, ...over }] }).length;
    expect([bad({}), bad({ zip: { ...a.zip, url: 'https://example.com/1.0.2/node.zip' } }) > 0, bad({ version: '9.9.9' }) > 0, bad({ packages: ['--pre'] }) > 0, bad({ packages: ['x @ https://example.com/x.whl'] }) > 0, bad({ id: '..' }) > 0]).toEqual([0, true, true, true, true, true]);
  });
});

describe('files a publisher gives only to a signed-in account that accepted its terms', () => {
  const gated = () => { const r = recipeOf(NODE()); return { ...r, addons: undefined, files: r.files.map((f) => ({ ...f, source: { ...f.source!, gated: true } })) } as Recipe; };
  const TOKEN = `hf_${'a'.repeat(34)}`;
  const protector = { kind: 'windows-dpapi' as const, protect: async (p: string) => `enc:${Buffer.from(p).toString('base64')}`, unprotect: async (c: string) => Buffer.from(c.slice(4), 'base64').toString() };

  it('no account connected: the card says where to accept them, the press is refused and nothing is asked for; an agent\'s press is refused too', async () => {
    const h = await hosts(NODE(), { gated: true, token: TOKEN }), { m, view } = await setup(gated(), h);
    expect(view().fetch!.signIn).toEqual({ repo: REPO, url: `https://huggingface.co/${REPO}`, connected: false });
    await expect(m.fetcher.start({ recipe: 'tiny-video' })).rejects.toThrow(/only to a Hugging Face account that accepted its terms\. Accept them at https:\/\/huggingface\.co\/test-org\/tiny-video, connect that account on this card/);
    await expect(m.fetcher.start({ recipe: 'tiny-video' }, { kind: 'agent', sessionId: 's', name: 'Orion' })).rejects.toThrow(/asks for a Hugging Face sign-in, which only the person at this PC uses/);
    expect(h.seen).toEqual([]);
  }, 30_000);

  it('connected: the same press downloads them, the sign-in sent for those files alone', async () => {
    const h = await hosts(NODE(), { gated: true, token: TOKEN }), auth = new HubAuth({ dataDir: tmp(), protector, hubBase: h.base });
    await auth.save(TOKEN);
    const { m, view } = await setup(gated(), h, { auth });
    expect(view().fetch!.signIn).toMatchObject({ connected: true });
    h.seen.length = 0;
    await m.fetcher.start({ recipe: 'tiny-video' });
    await m.fetcher.settled();
    expect(m.fetcher.view()).toMatchObject({ state: 'done', files: [{ verified: true }, { verified: true }] });
    expect(h.seen.filter((x) => x.auth).every((x) => x.url.includes('/resolve/') || x.url === '/api/whoami-v2')).toBe(true);
    expect(JSON.stringify([m.fetcher.view(), m.studio.report()])).not.toContain(TOKEN);
  }, 40_000);
});

describe('the three models of 2026-12-26', () => {
  it('hold to the recipe rules, each file with its size, SHA-256 and pinned source; only LTX-2.5 needs a sign-in and only Kandinsky an add-on', () => {
    for (const id of ['ltx-25-t2v', 'fasth3-t2v', 'kandinsky-6-lite-t2v']) {
      const r = RECIPES.find((x) => x.id === id)!;
      const untried = id === 'ltx-25-t2v'; // the other two ran on 2026-12-27 (docs/research/measurements/video-16gb-2026-12-27.md)
      expect([id, recipeProblems(r), !!r.untried, r.files.every((f) => f.bytes && f.sha256 && f.source)]).toEqual([id, [], untried, true]);
      // nothing on the card of a model nobody has run may read as a measurement; a model that ran says what card it ran on
      if (untried) expect(`${r.needs!.line} ${r.measured ?? ''}`).toMatch(/\(estimated\) $/);
      else expect([r.measured, r.needs!.line]).toEqual([expect.stringMatching(/ on a 16 GB card\./), expect.stringMatching(/\(RAM estimated\)$/)]);
    }
    expect(RECIPES.filter((r) => r.files.some((f) => f.source?.gated)).map((r) => r.id)).toEqual(['ltx-25-t2v']);
    expect(RECIPES.filter((r) => r.addons).map((r) => r.id)).toEqual(['kandinsky-6-lite-t2v']);
    // what another computer's own downloader cannot fetch is said, not tried
    expect([LTX25.files.some(fetchesElsewhere), K6.files.every(fetchesElsewhere)]).toEqual([false, false]);
  });
});
