import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalMedia } from '../local-media/service.js';
import { ModelLibrary } from '../local/models.js';
import { Z_IMAGE_TURBO as Z } from '../../shared/local-media-recipe-zimage.js';
import { fetchButtonText } from '../../shared/local-media-fetch.js';
import { RECIPES, type Recipe } from '../../shared/local-media-recipes.js';
import type { HardwareProfile } from '../../shared/local-hardware.js';

/**
 * A model card's one press on a PC with no ComfyUI (2026-12-27; the owner: "there is no one-click setup for any of these
 * cards"): it sets ComfyUI up, then downloads the model's files into it. One HTTP server on 127.0.0.1 stands in for GitHub and
 * Hugging Face, the archive is written here by Windows' own tar, and the home is a temp folder. Nothing is run.
 */

const GIB = 1024 ** 3, COMFY = 'Comfy-Org/ComfyUI', ASSET = 'ComfyUI_windows_portable_nvidia.7z', TAG = 'v0.46.0', REPO = 'test-org/tiny', COMMIT = 'b'.repeat(40);
const TAR = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } } });
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const write = (file: string, text: string | Buffer = '') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const tmp = () => { const d = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'lsp-')); cleanup.push(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 })); return d; };
async function until(what: string, test: () => unknown, ms = 15_000): Promise<void> { const end = Date.now() + ms; while (!test()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 20)); } }

const portable = (root: string) => {
  write(path.join(root, 'python_embeded', 'python.exe'), 'MZ not a real python');
  write(path.join(root, 'ComfyUI', 'main.py'), '# stand-in');
  write(path.join(root, 'ComfyUI', 'comfy', '__init__.py'));
  write(path.join(root, 'ComfyUI', 'comfyui_version.py'), '__version__ = "0.46.0"\n');
  write(path.join(root, 'ComfyUI', 'models', 'vae', 'put_vae_here'));
};
let packed: Buffer | undefined;
const archive = () => packed ??= (() => {
  const d = tmp(), out = path.join(d, 'out.7z');
  portable(path.join(d, 'src', 'ComfyUI_windows_portable'));
  execFileSync(TAR, ['--format', '7zip', '--options', '7zip:compression=store', '-cf', out, '-C', path.join(d, 'src'), 'ComfyUI_windows_portable'], { windowsHide: true, timeout: 30_000 });
  return fs.readFileSync(out);
})();

const BODIES = [Buffer.alloc(90_000, 7), Buffer.alloc(60_000, 9), Buffer.from('a small vae '.repeat(400))];
const TINY: Recipe = { ...Z, id: 'tiny-image', model: 'Tiny Image', files: Z.files.map((f, i) => ({ ...f, name: `tiny-${i}.safetensors`, bytes: BODIES[i]!.length, sha256: sha(BODIES[i]!), source: { repo: REPO, commit: COMMIT, path: `${f.folder}/tiny-${i}.safetensors` } })) };

/** GitHub's release list and file, and Hugging Face's file list and files. `slow`: ComfyUI's download trickles. */
async function net(o: { slow?: boolean; digest?: string } = {}) {
  const asked: string[] = [], zip = archive(), byPath = new Map(TINY.files.map((f, i) => [f.source!.path, BODIES[i]!]));
  let base = '';
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    asked.push(url);
    if (url === `/repos/${COMFY}/releases`) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([{ tag_name: TAG, published_at: '2026-11-18T22:55:32Z', draft: false, prerelease: false, assets: [{ name: ASSET, size: zip.length, digest: `sha256:${o.digest ?? sha(zip)}`, browser_download_url: `${base}/${COMFY}/releases/download/${TAG}/${ASSET}` }] }]));
    if (url === `/${COMFY}/releases/download/${TAG}/${ASSET}`) {
      res.writeHead(200, { 'content-length': zip.length });
      if (!o.slow) return void res.end(zip);
      let at = 0;
      const step = () => { if (res.destroyed) return; if (at >= zip.length) return void res.end(); res.write(zip.subarray(at, at + 64)); at += 64; setTimeout(step, 40); };
      return step();
    }
    if (url.startsWith(`/api/models/${REPO}/revision/${COMMIT}`)) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ sha: COMMIT, gated: false, siblings: [...byPath].map(([p, b]) => ({ rfilename: p, size: b.length, lfs: { sha256: sha(b), size: b.length } })) }));
    const file = byPath.get(url.replace(`/${REPO}/resolve/${COMMIT}/`, ''));
    if (file) return void res.writeHead(200, { 'content-length': file.length, 'x-linked-etag': `"${sha(file)}"` }).end(file);
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, asked };
}

const RTX = { id: 'rtx', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: null, deviceId: null, driver: null, integrated: { value: false, source: 'name' }, dedicatedTotalBytes: { value: 16 * GIB, source: 'cim' }, dedicatedUsedBytes: { value: null, source: 'none' }, dedicatedFreeBytes: { value: null, source: 'none' } };
const hardware = async () => ({ at: '2026-12-27T00:00:00Z', tookMs: 1, platform: 'win32', gpus: [RTX], left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 40 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] }) as unknown as HardwareProfile;

function setup(n: { base: string }, o: { free?: number; gpus?: false; recipes?: Recipe[] } = {}) {
  const root = tmp(), home = path.join(root, 'home'), data = path.join(root, 'data'), drive = async () => ({ freeBytes: o.free ?? 500 * GIB, totalBytes: 1000 * GIB });
  fs.mkdirSync(home);
  const lib = new ModelLibrary({ dataDir: data, drive, allowLoopbackHttp: true });
  cleanup.push(() => lib.shutdown());
  const m = new LocalMedia({
    dataDir: data, home, library: () => lib, hardware: o.gpus === false ? async () => null : hardware, install: { releases: { apiBase: n.base, downloadBase: n.base }, downloadHosts: ['127.0.0.1'], drive, diskPollMs: 50 },
    fetch: { hubBase: n.base, hosts: ['127.0.0.1'], drive },
  });
  cleanup.push(() => m.shutdown());
  const list = o.recipes ?? [TINY];
  m.studio.recipes = () => list;
  const target = path.join(home, 'Lattice Aspect', 'ComfyUI', 'ComfyUI_windows_portable');
  return { m, lib, home, target, models: path.join(target, 'ComfyUI', 'models'), view: () => m.studio.report().recipes.find((r) => r.recipe.id === TINY.id)! };
}

describe('a model card on a PC with no ComfyUI', () => {
  it('every shipped model has the one press, with ComfyUI, its add-on and its files in it', async () => {
    const { m, target } = setup(await net(), { recipes: [...RECIPES] });
    const cards = m.studio.report().recipes;
    expect(cards.map((c) => [c.recipe.id, c.readiness, !!c.fetch?.setup, c.fetch?.fetchCount, c.fetch?.addons?.length ?? 0])).toEqual(RECIPES.map((r) => [r.id, 'no-comfyui', true, r.files.length, r.addons?.length ?? 0]));
    for (const c of cards) expect([c.recipe.id, fetchButtonText(c.fetch!)]).toEqual([c.recipe.id, expect.stringMatching(/^Set up and download \([\d.]+ GB\)$/)]);
    for (const c of cards) for (const f of c.fetch!.files) expect(f.dir!.startsWith(path.join(target, 'ComfyUI', 'models'))).toBe(true);
    // the one whose publisher asks for an account still says so first
    expect(cards.find((c) => c.recipe.id === 'ltx-25-t2v')!.fetch!.signIn).toMatchObject({ connected: false });
  });

  it('one press sets ComfyUI up, then downloads and checks the files into it, and the card says they are in', async () => {
    const n = await net(), { m, target, models, view } = setup(n);
    const started = await m.fetcher.start({ recipe: TINY.id });
    expect(started).toMatchObject({ state: 'running', step: 'setup', recipe: TINY.id, totalBytes: BODIES.reduce((s, b) => s + b.length, 0) });
    await m.fetcher.settled();
    expect(m.fetcher.view()).toMatchObject({ state: 'done', files: BODIES.map((b) => ({ state: 'done', verified: true, receivedBytes: b.length })) });
    TINY.files.forEach((f, i) => expect(fs.readFileSync(path.join(models, f.folder, f.name)).equals(BODIES[i]!)).toBe(true));
    expect(fs.existsSync(path.join(target, 'python_embeded', 'python.exe'))).toBe(true);
    expect(view()).toMatchObject({ readiness: 'unknown', here: 'verified' });
    expect(view().fetch).toBeUndefined();
    // Create has a ComfyUI to start now
    expect(m.studio.report().comfy).toEqual({ state: 'stopped', newProfile: true });
  });

  it('shows what ComfyUI\'s setup is doing, and Cancel stops all of it with nothing of the model fetched; the next press finishes', async () => {
    const n = await net({ slow: true }), { m, view, target } = setup(n);
    await m.fetcher.start({ recipe: TINY.id });
    await until('ComfyUI to download', () => (m.fetcher.view()!.setup?.receivedBytes ?? 0) > 0);
    expect(m.fetcher.view()).toMatchObject({ step: 'setup', setup: { doing: 'Download', totalBytes: archive().length } });
    await expect(m.fetcher.start({ recipe: TINY.id })).rejects.toThrow(/already downloading/);
    const ended = await m.fetcher.cancel();
    expect(ended).toMatchObject({ state: 'cancelled', detail: expect.stringMatching(/ComfyUI was not set up, so nothing else was downloaded\. Cancelled at "download"/) });
    expect(n.asked.some((u) => u.includes(REPO))).toBe(false);
    expect(fs.existsSync(target)).toBe(false);
    expect(view().fetch).toMatchObject({ setup: { version: TAG }, fetchCount: 3 });
  });

  it('a ComfyUI download that is not the release\'s ends the press with why, and nothing else is fetched', async () => {
    const n = await net({ digest: 'c'.repeat(64) }), { m } = setup(n);
    await m.fetcher.start({ recipe: TINY.id });
    await m.fetcher.settled();
    expect(m.fetcher.view()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/^ComfyUI was not set up, so nothing else was downloaded\. Failed at "download"/) });
    expect(n.asked.some((u) => u.includes(REPO))).toBe(false);
  });

  it('refuses before anything is downloaded: no room for all of it, no card that runs it, and an agent\'s or the voice\'s press', async () => {
    const n = await net(), small = setup(n, { free: GIB + 100_000 });
    await expect(small.m.fetcher.start({ recipe: TINY.id })).rejects.toThrow(/Not enough room .* ComfyUI and Tiny Image's files need .* Nothing was downloaded/);
    await expect(setup(n, { gpus: false }).m.fetcher.start({ recipe: TINY.id })).rejects.toThrow(/ComfyUI cannot be set up now: .* Nothing was downloaded/);
    const { m } = setup(n);
    await expect(m.fetcher.start({ recipe: TINY.id }, { kind: 'agent', sessionId: 's', name: 'A' })).rejects.toThrow(/for the person at it/);
    await expect(m.fetcher.start({ recipe: TINY.id }, { kind: 'voice' })).rejects.toThrow(/for the person at it/);
    expect(n.asked.filter((u) => u.includes('download') || u.includes(REPO))).toEqual([]);
  });

  it('a ComfyUI in that folder already, on no list, is used rather than downloaded again; one on the list that is gone does not stand in the way', async () => {
    const n = await net(), { m, home, target, models } = setup(n), gone = path.join(home, 'old', 'ComfyUI_windows_portable');
    portable(gone);
    await m.addInstalls({ folder: gone });
    fs.rmSync(path.join(home, 'old'), { recursive: true, force: true });
    expect(m.studio.report().comfy).toMatchObject({ state: 'none', detail: expect.stringMatching(/not usable now/) });
    portable(target);
    await m.fetcher.start({ recipe: TINY.id });
    await m.fetcher.settled();
    expect(m.fetcher.view()).toMatchObject({ state: 'done' });
    expect(fs.existsSync(path.join(models, TINY.files[0]!.folder, TINY.files[0]!.name))).toBe(true);
    expect(n.asked.some((u) => u.includes('/releases'))).toBe(false);
  });

  it('a launch profile whose ComfyUI folder is gone is not what Create starts: every card has its one press, and it finishes', async () => {
    const n = await net(), { m, home, view, target } = setup(n), gone = path.join(home, 'old', 'ComfyUI_windows_portable');
    portable(gone);
    // its own model folders too, as on the owner's PC: with those, a card's files read "Not checked yet"
    write(path.join(gone, 'ComfyUI', 'extra_model_paths.yaml'), 'mine:\n  base_path: F:/models\n  vae: vae\n');
    const [install] = (await m.addInstalls({ folder: gone })).added;
    const profile = await m.createProfile({ name: 'ComfyUI', install: install!.install.id, port: 8188, memory: ['dynamic-vram'], manager: false });
    expect(m.studio.report().comfy).toMatchObject({ state: 'stopped', profile: 'ComfyUI' });
    fs.rmSync(path.join(home, 'old'), { recursive: true, force: true });
    expect(m.get(profile.profile.id)).toMatchObject({ commandProblem: expect.stringMatching(/is not there now/) });
    expect(m.studio.report().comfy).toMatchObject({ state: 'none', detail: expect.stringMatching(/not usable now/) });
    expect(view()).toMatchObject({ readiness: 'no-comfyui', fetch: { fetchCount: 3, setup: { dir: target } } });
    await m.fetcher.start({ recipe: TINY.id });
    await m.fetcher.settled();
    expect(m.fetcher.view()).toMatchObject({ state: 'done' });
    expect(view()).toMatchObject({ readiness: 'unknown', here: 'verified' });
    expect(m.studio.report().comfy).toEqual({ state: 'stopped', newProfile: true });
  });
});
