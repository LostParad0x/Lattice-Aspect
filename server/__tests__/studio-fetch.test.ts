import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, call, NO_PAGE_KEY } from './helpers.js';
import { LocalMedia } from '../local-media/service.js';
import { ModelLibrary, RATE_WINDOW_MS, hostAllowed, recentRate, type DriveSpace } from '../local/models.js';
import { HUB_FILE_HOSTS } from '../local-media/fetch.js';
import { MINIMAX_H3_T2V as H3 } from '../../shared/local-media-recipe-h3.js';
import { Z_IMAGE_TURBO as Z } from '../../shared/local-media-recipe-zimage.js';
import { NO_SOURCE_TEXT, fetchButtonText, leftText, speedText } from '../../shared/local-media-fetch.js';
import { RECIPES, recipeProblems, type Recipe } from '../../shared/local-media-recipes.js';
import { hereText } from '../../shared/local-media-studio.js';

/**
 * Creative Studio's Download the missing files (2026-11-23). Stand-ins only: ComfyUI is fixtures/fake-comfyui.cjs on a free
 * port (it lists the files really in its model folders and answers /internal/folder_paths as ComfyUI does), Hugging Face is
 * an HTTP server on 127.0.0.1 this file starts (the file list at a commit, a redirect to its storage with x-linked-etag, Range),
 * every folder is the test's own under TEMP, and the drive's free space is a stand-in. No network, no real model, nothing of
 * the owner's.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const COMFY = path.join(here, 'fixtures', 'fake-comfyui.cjs');
const GIB = 1024 ** 3;
const children: ChildProcess[] = [];
const cleanup: Array<() => unknown> = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } }
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) { try { c.kill(); } catch { /* gone */ } }
});

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const write = (file: string, text: string | Buffer = '') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const freePort = async () => { const s = net.createServer(); await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); const p = (s.address() as net.AddressInfo).port; await new Promise<void>((r) => s.close(() => r())); return p; };
async function until<T>(what: string, fn: () => T | undefined | false, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(40); }
}

/** A portable ComfyUI as its files look, with the model folders asked for (nothing in it runs). */
function comfy(folders: string[] = [], yaml?: string) {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'lsf-'));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(dir, 'ComfyUI_windows_portable'), main = path.join(root, 'ComfyUI');
  write(path.join(root, 'python_embeded', 'python.exe'), 'not a real python');
  write(path.join(main, 'main.py'), '# stand-in main.py\n');
  fs.mkdirSync(path.join(main, 'comfy'), { recursive: true });
  write(path.join(main, 'comfyui_version.py'), '__version__ = "0.42.1"\n');
  for (const f of folders) fs.mkdirSync(path.join(main, 'models', f), { recursive: true });
  if (yaml) write(path.join(main, 'extra_model_paths.yaml'), yaml);
  return { dir, data: path.join(dir, 'data'), root, models: path.join(main, 'models') };
}

// a recipe of tiny files, so a whole download runs in a moment: Z-Image Turbo's shape with three small bodies; the VAE has
// no SHA-256 in the recipe, so Hugging Face's list gives it
const COMMIT = 'a'.repeat(40), REPO = 'test-org/tiny-image';
const BODIES = [Buffer.alloc(300_000, 7), Buffer.alloc(200_000, 9), Buffer.from('a small vae '.repeat(4000))];
const NAMES = ['tiny_image_bf16.safetensors', 'tiny_encoder.safetensors', 'tiny_vae.safetensors'];
const TINY: Recipe = {
  ...Z, id: 'tiny-image', name: 'Tiny Image Â· text to image', model: 'Tiny Image',
  files: Z.files.map((f, i) => ({ ...f, name: NAMES[i]!, bytes: BODIES[i]!.length, ...(i === 2 ? { sha256: undefined } : { sha256: sha(BODIES[i]!) }), source: { repo: REPO, commit: COMMIT, path: `split_files/${f.folder}/${NAMES[i]}` } })),
};

/** files: a path's body in the list and in the storage alike; serve: in the storage only (a body that is not the list's). */
interface HubOpts { gated?: boolean; listSize?: Record<string, number>; files?: Record<string, Buffer>; serve?: Record<string, Buffer>; slow?: string; offer?: boolean }
/** Hugging Face as its routes answer: the file list at a commit, each file sent on to its storage with x-linked-etag, Range. */
async function hub(o: HubOpts = {}) {
  const seen: Array<{ url: string; range?: string; auth?: string; cookie?: string }> = [];
  const byPath = new Map(TINY.files.map((f, i) => [f.source!.path, o.files?.[f.source!.path] ?? BODIES[i]!]));
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    seen.push({ url, ...(req.headers.range ? { range: req.headers.range } : {}), ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}) });
    if (url.startsWith(`/api/models/${REPO}/revision/${COMMIT}`)) {
      const siblings = [...byPath].map(([p, b]) => ({ rfilename: p, size: b.length, lfs: { sha256: sha(b), size: o.listSize?.[p] ?? b.length } }));
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ sha: COMMIT, gated: o.gated ? 'manual' : false, siblings }));
    }
    const resolve = new RegExp(`^/${REPO}/resolve/${COMMIT}/(.+)$`).exec(url);
    if (resolve) {
      const p = decodeURIComponent(resolve[1]!), b = byPath.get(p);
      if (!b) return void res.writeHead(404).end();
      return void res.writeHead(302, { location: `/storage/${encodeURIComponent(p)}`, ...(o.offer !== false ? { 'x-linked-etag': `"${sha(b)}"` } : {}) }).end();
    }
    const store = /^\/storage\/(.+)$/.exec(url);
    if (store) {
      const p = decodeURIComponent(store[1]!), b = o.serve?.[p] ?? byPath.get(p);
      if (!b) return void res.writeHead(404).end();
      const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? ''), start = m ? Number(m[1]) : 0, part = b.subarray(start);
      const headers = { 'content-length': String(part.length), etag: `"${sha(b).slice(0, 16)}"` };
      if (m) res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${b.length - 1}/${b.length}` }); else res.writeHead(200, headers);
      if (o.slow === p) {
        // a slow body: 16 KiB every 40 ms, so a test can watch it and cancel it
        let at = 0;
        const step = () => { if (res.destroyed) return; if (at >= part.length) return void res.end(); res.write(part.subarray(at, at + 16_384)); at += 16_384; setTimeout(step, 40); };
        return step();
      }
      return void res.end(part);
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
  return { base: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, seen, asked: (p: string) => seen.filter((x) => x.url.includes(encodeURIComponent(p)) || x.url.includes(p)) };
}

const standin = (env: Record<string, string> = {}) => (_command: string, args: string[], options: SpawnOptions) => {
  const c = nodeSpawn(process.execPath, [COMFY, ...args], { ...options, env: { ...options.env, STANDIN_MODE: 'ok', STANDIN_LIFE_MS: '30000', STANDIN_MODELS: '{}', ...env } });
  children.push(c);
  return c;
};

/** The service with a model library (Hugging Face at the stand-in, loopback HTTP allowed), the tiny recipe as its only shipped model. */
async function setup(s: ReturnType<typeof comfy>, h: Awaited<ReturnType<typeof hub>>, o: { drive?: DriveSpace; env?: Record<string, string>; dataDir?: string; recipes?: Recipe[]; pause?: ConstructorParameters<typeof LocalMedia>[0]['pause'] } = {}) {
  const drive = async () => o.drive ?? { freeBytes: 500 * GIB, totalBytes: 1000 * GIB };
  const dataDir = o.dataDir ?? s.data;
  const lib = new ModelLibrary({ dataDir, pause: o.pause, drive, allowLoopbackHttp: true, idleMs: 5_000, headersMs: 5_000 });
  cleanup.push(() => lib.shutdown());
  const m = new LocalMedia({ dataDir, pause: o.pause, spawn: standin(o.env), pollMs: 100, graceMs: 500, guardEveryMs: 60_000, followEveryMs: 50, commandLineOf: async () => null, quickPorts: [await freePort()], library: () => lib, fetch: { hubBase: h.base, hosts: ['127.0.0.1'], drive } });
  cleanup.push(() => m.shutdown());
  const list = o.recipes ?? [TINY];
  m.studio.recipes = () => list;
  await m.addInstalls({ folder: s.root });
  return { m, lib };
}
const viewOf = (m: LocalMedia, id = TINY.id) => m.studio.report().recipes.find((r) => r.recipe.id === id)!;
const running = async (m: LocalMedia) => { await m.quickStart({}); return until('ComfyUI to answer and list its files', () => { const v = viewOf(m); return m.studio.report().comfy.state === 'running' && (v.readiness === 'missing' || v.readiness === 'ready') ? v : undefined; }, 20_000); };

describe('the recipes name where each file is published', () => {
  it('every shipped file has a pinned source now (MiniMax H3 since 2026-11-23, at the commit its list was read), and the format still holds', () => {
    for (const r of RECIPES) expect([r.id, recipeProblems(r)]).toEqual([r.id, []]);
    expect(H3.files.map((f) => f.source)).toEqual(H3.files.map((f) => ({ repo: 'Comfy-Org/MiniMax-H3', commit: '4b53a35191437de05370da548e59aeabe2a5a09a', path: `${f.folder}/${f.name}` })));
    // the two whose hashes were never read from the owner's own files carry none: the list's at that commit checks them
    expect(H3.files.filter((f) => !f.sha256).map((f) => f.name)).toEqual(['minimax_h3_fl2va_pruned_fp8_scaled.safetensors', 'minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors']);
  });

  it('the words: the button with the total, a speed, the time left; the hosts a file may come from', () => {
    expect(fetchButtonText({ fetchCount: 3, fetchBytes: 20_690_152_836 })).toBe('Download the missing files (20.7 GB)');
    expect(fetchButtonText({ fetchCount: 1, fetchBytes: 335_304_388 })).toBe('Download the missing file (335 MB)');
    const addon = { id: 'kandinsky6', self: undefined } as unknown as NonNullable<Parameters<typeof fetchButtonText>[0]['addons']>[number];
    expect(fetchButtonText({ fetchCount: 7, fetchBytes: 18_300_000_000, addons: [addon] })).toBe('Download the files and add-on (18.3 GB)');
    expect(fetchButtonText({ fetchCount: 0, fetchBytes: 102_000_000, addons: [addon] })).toBe('Install the add-on (102 MB)');
    expect(speedText(102_600_000)).toBe('103 MB/s');
    expect(leftText({ receivedBytes: 0, totalBytes: 20e9, bytesPerSecond: 100e6 })).toBe('about 3 minutes left');
    expect(leftText({ receivedBytes: 0, totalBytes: 20e9, bytesPerSecond: null })).toBeUndefined();
    for (const h of ['huggingface.co', 'cdn-lfs.huggingface.co', 'cas-bridge.xethub.hf.co', 'us.aws.cdn.hf.co']) expect([h, hostAllowed(h, HUB_FILE_HOSTS)]).toEqual([h, true]);
    for (const h of ['huggingface.co.evil.net', 'evilhf.co', 'objects.githubusercontent.com']) expect([h, hostAllowed(h, HUB_FILE_HOSTS)]).toEqual([h, false]);
  });
});

describe('the speed a download shows', () => {
  it('is the plain average of the bytes written over the last five seconds up to now: a pause between bursts counts, and so does the time since the last byte', () => {
    // a burst of 1 MB in the first 200 ms, then nothing until 2 s: 0.5 MB/s, not the 5 MB/s the first-to-last samples gave
    expect(recentRate([[0, 0], [100, 500_000], [200, 1_000_000]], 2_000, 1_000_000)).toBe(500_000);
    // bursts with pauses: from the newest sample at or before five seconds ago up to now (the first-to-last samples inside the
    // window gave 10 MB/s at 10 s: the 1 MB between 6.0 and 6.1 s alone)
    const bursts: Array<[number, number]> = [[0, 0], [1_000, 1_000_000], [1_100, 2_000_000], [4_000, 2_000_000], [4_100, 3_000_000], [6_000, 4_000_000], [6_100, 5_000_000]];
    expect(recentRate(bursts, 10_000, 5_000_000)).toBe(Math.round((5_000_000 - 3_000_000) * 1000 / (10_000 - 4_100)));
    expect(recentRate(bursts, 9_000, 5_000_000)).toBe(600_000);
    // a steady line reads its own speed
    const steady = Array.from({ length: 101 }, (_, i) => [i * 100, i * 1_000_000] as [number, number]);
    expect(recentRate(steady, 10_000, 100_000_000)).toBe(10_000_000);
    // too little to go on, or nothing
    expect([recentRate([[0, 0]], 300, 10), recentRate([], 1_000, 0), RATE_WINDOW_MS]).toEqual([null, null, 5_000]);
  });
});

describe('the plan: which files are missing, where each goes, and which the person gets', () => {
  it('before ComfyUI has run: the files not in the install\'s own models folders, each into its folder (made at the press when only models\\ is there); none when the install names folders of its own', async () => {
    const s = comfy(['vae', 'clip']), h = await hub();
    const { m } = await setup(s, h);
    const v = viewOf(m);
    expect(v.readiness).toBe('unknown');
    expect(v.fetch).toMatchObject({ recipe: TINY.id, fetchCount: 3, fetchBytes: BODIES.reduce((n, b) => n + b.length, 0), note: expect.stringMatching(/not in this install's own models folders/) });
    expect(v.fetch!.files.map((f) => [f.name, f.dir, f.dirFrom, !!f.create])).toEqual([
      [NAMES[0], path.join(s.models, 'diffusion_models'), 'install', true],
      [NAMES[1], path.join(s.models, 'clip'), 'install', false],
      [NAMES[2], path.join(s.models, 'vae'), 'install', false],
    ]);
    // a file already there by name is not offered
    write(path.join(s.models, 'vae', NAMES[2]!), 'x');
    expect(viewOf(m).fetch!.files.map((f) => f.name)).toEqual([NAMES[0], NAMES[1]]);
    // an install whose extra_model_paths.yaml names folders of its own: nothing is said until ComfyUI lists its files
    const t = comfy(['vae'], 'comfyui:\n  base_path: D:/elsewhere/models\n  checkpoints: checkpoints/\n');
    const other = await setup(t, h);
    expect(viewOf(other.m).readiness).toBe('unknown');
    expect(viewOf(other.m).fetch).toBeUndefined();
  }, 30_000);

  it('a file with no pinned source is "get this one yourself" with its folder; a folder that is a link or not there is said, never guessed', async () => {
    const s = comfy(['vae', 'text_encoders']), h = await hub();
    const noSource: Recipe = { ...TINY, files: TINY.files.map((f, i) => (i === 1 ? { ...f, source: undefined } : f)) };
    const { m } = await setup(s, h, { recipes: [noSource] });
    const plan = viewOf(m).fetch!;
    expect(plan.fetchCount).toBe(2);
    expect(plan.files[1]).toMatchObject({ name: NAMES[1], dir: path.join(s.models, 'text_encoders'), self: NO_SOURCE_TEXT });
    // no models folder of its own at all: each file says where it could not be established
    const bare = comfy([]);
    fs.rmSync(path.join(bare.root, 'ComfyUI', 'models'), { recursive: true, force: true });
    const b = await setup(bare, h);
    const p = viewOf(b.m).fetch!;
    expect(p.fetchCount).toBe(0);
    for (const f of p.files) expect(f.self).toMatch(/^Lattice Aspect could not establish where this ComfyUI keeps its \w+ files: this install has no models folder of its own/);
    // a kind's folder that is a link: refused by name, not written through
    const linked = comfy(['vae']);
    const target = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'lsf-t-'));
    cleanup.push(() => fs.rmSync(target, { recursive: true, force: true }));
    fs.symlinkSync(target, path.join(linked.models, 'diffusion_models'), 'junction');
    const l = await setup(linked, h);
    expect(viewOf(l.m).fetch!.files[0]).toMatchObject({ name: NAMES[0], self: expect.stringMatching(/is a link; Lattice Aspect does not write through one/) });
  }, 40_000);
});

describe('one click: every missing file downloaded, verified and in place, and the recipe ready by itself', () => {
  it('with ComfyUI running: its own folder list says where, Hugging Face\'s list at the commit is read, each file comes through a redirect with x-linked-etag, and the recipe turns ready from ComfyUI\'s own listing', async () => {
    const s = comfy(['vae', 'text_encoders', 'unet']), h = await hub();
    const { m } = await setup(s, h);
    const before = await running(m);
    expect(before.readiness).toBe('missing');
    await until('ComfyUI\'s folder list', () => viewOf(m).fetch?.files.every((f) => f.dirFrom === 'comfyui'));
    // models\diffusion_models is preferred to models\unet, which ComfyUI lists first, once it is there; unet is the one there now
    expect(viewOf(m).fetch!.files.map((f) => f.dir)).toEqual([path.join(s.models, 'unet'), path.join(s.models, 'text_encoders'), path.join(s.models, 'vae')]);
    const started = await m.fetcher.start({ recipe: TINY.id });
    expect(started).toMatchObject({ state: 'running', recipe: TINY.id, files: [{ name: NAMES[0] }, { name: NAMES[1] }, { name: NAMES[2] }] });
    await m.fetcher.settled();
    const done = m.fetcher.view()!;
    expect(done).toMatchObject({ state: 'done', receivedBytes: BODIES.reduce((n, b) => n + b.length, 0), detail: expect.stringMatching(/^All 3 files downloaded and verified\./) });
    expect(done.files.map((f) => [f.name, f.state, f.verified, f.sha256From])).toEqual([
      [NAMES[0], 'done', true, 'the recipe'], [NAMES[1], 'done', true, 'the recipe'], [NAMES[2], 'done', true, `Hugging Face's file list at ${COMMIT.slice(0, 7)}`],
    ]);
    for (const [i, dir] of [[0, 'unet'], [1, 'text_encoders'], [2, 'vae']] as const) expect(fs.readFileSync(path.join(s.models, dir, NAMES[i]!)).equals(BODIES[i]!)).toBe(true);
    // no part or note left, and nothing written anywhere else
    expect(fs.readdirSync(path.join(s.models, 'vae'))).toEqual([NAMES[2]]);
    // ready by itself, from ComfyUI's own listing asked again: no plan, no button
    const after = await until('the recipe to turn ready', () => { const v = viewOf(m); return v.readiness === 'ready' ? v : undefined; });
    expect(after.fetch).toBeUndefined();
    // what Hugging Face was sent: the list at the pinned commit, each file at it, no sign-in or cookie of any kind
    expect(h.seen.filter((x) => x.url.startsWith('/api/models/')).map((x) => x.url)).toEqual([`/api/models/${REPO}/revision/${COMMIT}?blobs=true`]);
    expect(h.seen.some((x) => x.auth || x.cookie)).toBe(false);
    expect(h.asked(`/resolve/${COMMIT}/split_files/vae/${NAMES[2]}`)).toHaveLength(1);
    // the progress stays on the service after it ends (a reload reads it), and a second press has nothing to do
    expect(m.studio.report().fetch).toMatchObject({ id: done.id, state: 'done' });
    await expect(m.fetcher.start({ recipe: TINY.id })).rejects.toThrow(/has every file it needs already/);
  }, 60_000);

  it('before ComfyUI has run: into the install\'s own folders, models\\diffusion_models made; the plan is gone once the files are there', async () => {
    const s = comfy(['vae', 'text_encoders']), h = await hub();
    const { m } = await setup(s, h);
    await m.fetcher.start({ recipe: TINY.id });
    await m.fetcher.settled();
    expect(m.fetcher.view()).toMatchObject({ state: 'done' });
    expect(fs.readFileSync(path.join(s.models, 'diffusion_models', NAMES[0]!)).equals(BODIES[0]!)).toBe(true);
    expect(viewOf(m).fetch).toBeUndefined();
  }, 30_000);

  it('after the download, before ComfyUI has run: the recipe says its files are here and verified (never "Not checked yet"); files put there by hand are "here"', async () => {
    const s = comfy(['diffusion_models', 'vae', 'text_encoders']), h = await hub();
    const { m } = await setup(s, h);
    // nothing there yet: the plan, and the plain "asks ComfyUI once it runs" with no here
    expect([viewOf(m).readiness, viewOf(m).here, viewOf(m).fetch?.fetchCount]).toEqual(['unknown', undefined, 3]);
    await m.fetcher.start({ recipe: TINY.id });
    await m.fetcher.settled();
    const after = viewOf(m);
    expect([after.readiness, after.here, after.fetch, after.note]).toEqual(['unknown', 'verified', undefined, hereText('verified')]);
    expect(after.note).toBe('Its files are here and verified; ComfyUI checks them when it first runs, and Create starts it.');
    // a service that did not download them (a restart) finds them where ComfyUI reads them, but does not claim it verified them
    const again = new LocalMedia({ dataDir: s.data, spawn: standin(), commandLineOf: async () => null, library: () => undefined, fetch: { hubBase: h.base, hosts: ['127.0.0.1'] } });
    cleanup.push(() => again.shutdown());
    again.studio.recipes = () => [TINY];
    expect([viewOf(again).readiness, viewOf(again).here, viewOf(again).note]).toEqual(['unknown', 'here', 'Its files are here; ComfyUI checks them when it first runs, and Create starts it.']);
    // one file gone: neither, and the plan offers it again
    fs.rmSync(path.join(s.models, 'vae', NAMES[2]!));
    expect([viewOf(again).here, viewOf(again).fetch?.fetchCount]).toEqual([undefined, 1]);
  }, 30_000);

  it('Cancel keeps the part of the file it was on, and the next press resumes it with a Range header; the progress shows bytes and which file', async () => {
    const big = Buffer.alloc(2_000_000, 3);
    const recipe: Recipe = { ...TINY, files: [{ ...TINY.files[0]!, bytes: big.length, sha256: sha(big) }] };
    const s = comfy(['diffusion_models']), h = await hub({ slow: TINY.files[0]!.source!.path, files: { [TINY.files[0]!.source!.path]: big } });
    const { m } = await setup(s, h, { recipes: [recipe] });
    await m.fetcher.start({ recipe: TINY.id });
    const mid = await until('bytes to arrive', () => { const v = m.fetcher.view(); return v && v.receivedBytes > 100_000 ? v : undefined; });
    expect(mid).toMatchObject({ state: 'running', step: 'download', current: 0, files: [{ name: NAMES[0], state: 'downloading' }] });
    // Pause everything lists it as one job; the model manager's own Cancel points at the card
    expect(m.fetcher.pauseSource().work()).toMatchObject([{ kind: 'job', title: 'Creative Studio download: Tiny Image\'s files (file 1 of 1)', cooperative: true }]);
    const cancelled = await m.fetcher.cancel();
    expect(cancelled).toMatchObject({ state: 'cancelled', detail: expect.stringMatching(/^Cancelled\. The .* of tiny_image_bf16\.safetensors downloaded so far is kept: Click Download the missing files again/) });
    const part = path.join(s.models, 'diffusion_models', `${NAMES[0]}.part`);
    const kept = fs.statSync(part).size;
    expect(kept).toBeGreaterThan(0);
    expect(viewOf(m).fetch!.files[0]!.keptBytes).toBe(kept);
    await m.fetcher.start({ recipe: TINY.id });
    await m.fetcher.settled();
    expect(m.fetcher.view()).toMatchObject({ state: 'done', files: [{ state: 'done', verified: true }] });
    expect(fs.readFileSync(path.join(s.models, 'diffusion_models', NAMES[0]!)).equals(big)).toBe(true);
    expect(Number(/\d+/.exec(h.asked('/storage/').at(-1)!.range!)![0])).toBeGreaterThanOrEqual(kept);
  }, 60_000);
});

describe('what refuses it, and what is never done', () => {
  it('a gated repository, a size that is not the list\'s, and a body whose SHA-256 is not the one it must have: nothing kept', async () => {
    const s = comfy(['vae', 'text_encoders', 'diffusion_models']);
    const gated = await hub({ gated: true });
    const a = await setup(s, gated);
    await a.m.fetcher.start({ recipe: TINY.id });
    await a.m.fetcher.settled();
    expect(a.m.fetcher.view()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/is gated on Hugging Face now \(it asks for a sign-in\), which the recipe does not expect\. Nothing was downloaded\./) });
    expect(gated.seen.some((x) => x.url.includes('/resolve/'))).toBe(false);
    await a.m.shutdown();

    const t = comfy(['vae', 'text_encoders', 'diffusion_models']);
    const sized = await hub({ listSize: { [TINY.files[1]!.source!.path]: 999 } });
    const b = await setup(t, sized);
    await b.m.fetcher.start({ recipe: TINY.id });
    await b.m.fetcher.settled();
    expect(b.m.fetcher.view()).toMatchObject({ state: 'failed', detail: expect.stringMatching(/tiny_encoder\.safetensors is 999 bytes in .* list, not the 200,000 the recipe says\. Nothing was downloaded\./) });
    expect(sized.seen.some((x) => x.url.includes('/resolve/'))).toBe(false);

    const u = comfy(['vae', 'text_encoders', 'diffusion_models']);
    const wrong = await hub({ serve: { [TINY.files[0]!.source!.path]: Buffer.alloc(BODIES[0]!.length, 1) }, offer: false });
    const c = await setup(u, wrong);
    await c.m.fetcher.start({ recipe: TINY.id });
    await c.m.fetcher.settled();
    expect(c.m.fetcher.view()).toMatchObject({ state: 'failed', files: [{ state: 'failed' }, { state: 'waiting' }, { state: 'waiting' }], detail: expect.stringMatching(/isn’t the file that was published/) });
    expect(fs.readdirSync(path.join(u.models, 'diffusion_models'))).toEqual([]);
  }, 60_000);

  it('refused while paused, beside another transfer, with no room, and without the Local models downloader; a file that appears is never overwritten', async () => {
    const s = comfy(['vae', 'text_encoders', 'diffusion_models']), h = await hub();
    let held: string | undefined;
    const pause = { holding: () => held } as unknown as NonNullable<ConstructorParameters<typeof LocalMedia>[0]['pause']>;
    const { m, lib } = await setup(s, h, { pause });
    held = 'Lattice Aspect is paused.';
    expect(viewOf(m).fetch!.blocked).toBe('Lattice Aspect is paused.');
    await expect(m.fetcher.start({ recipe: TINY.id })).rejects.toThrow(/^Lattice Aspect is paused\. Nothing was downloaded\.$/);
    held = undefined;
    const other = lib.reserveTransfer('An engine install is running (llama.cpp). One transfer at a time.');
    await expect(m.fetcher.start({ recipe: TINY.id })).rejects.toThrow(/An engine install is running/);
    lib.releaseTransfer(other);
    const small = comfy(['vae', 'text_encoders', 'diffusion_models']);
    const tight = await setup(small, h, { drive: { freeBytes: GIB + 1000, totalBytes: 2 * GIB } });
    await expect(tight.m.fetcher.start({ recipe: TINY.id })).rejects.toThrow(/^Not enough room on .*: Tiny Image's files need 548 KB more, and it has 1\.07 GB free \(1\.07 GB is kept spare\)\. Nothing was downloaded\.$/);
    m.studio.recipes = () => [TINY];
    const off = new LocalMedia({ dataDir: path.join(s.dir, 'other-data'), library: () => undefined });
    cleanup.push(() => off.shutdown());
    off.studio.recipes = () => [TINY];
    await off.addInstalls({ folder: s.root });
    expect(viewOf(off).fetch!.blocked).toMatch(/Local models' downloader, and the Local models module is off/);
    await expect(off.fetcher.start({ recipe: TINY.id })).rejects.toThrow(/Local models module is off/);
    // a file of that name put there after the plan was read: left as it is, said, and never overwritten
    write(path.join(s.models, 'vae', NAMES[2]!), 'mine');
    await m.fetcher.start({ recipe: TINY.id });
    await m.fetcher.settled();
    expect(fs.readFileSync(path.join(s.models, 'vae', NAMES[2]!), 'utf8')).toBe('mine');
  }, 60_000);

  it('the routes: every change holds the page key, the approval token and the Origin; the report carries the plan and the progress', async () => {
    const s = comfy(['vae', 'text_encoders', 'diffusion_models']), h = await hub(), app = testApp();
    const { m } = await setup(s, h, { dataDir: app.config.dataDir });
    app.ctx.localMedia = m;
    const headers = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': app.ctx.orchestration.approvalToken };
    for (const [url, body] of [['/api/local-media/studio/fetch', { recipe: TINY.id }], ['/api/local-media/studio/fetch/cancel', {}]] as const) {
      expect((await call(app.app, 'POST', url, body, { ...headers, ...NO_PAGE_KEY })).status, url).toBe(403);
      expect((await call(app.app, 'POST', url, body, { origin: 'http://127.0.0.1:4871' })).status, url).toBe(403);
      expect((await call(app.app, 'POST', url, body, { 'x-agentic-os-approval': app.ctx.orchestration.approvalToken })).status, url).toBe(403);
    }
    expect((await call(app.app, 'POST', '/api/local-media/studio/fetch/cancel', {}, headers)).status).toBe(409);
    expect((await call(app.app, 'POST', '/api/local-media/studio/fetch', { recipe: 'nope' }, headers)).status).toBe(400);
    const r = await call(app.app, 'POST', '/api/local-media/studio/fetch', { recipe: TINY.id }, headers);
    expect(r.status).toBe(200);
    expect(r.json.fetch).toMatchObject({ recipe: TINY.id, by: 'owner' });
    await m.fetcher.settled();
    expect((await call(app.app, 'GET', '/api/local-media/studio')).json.fetch).toMatchObject({ state: 'done' });
    // Pause everything lists it while it runs (its source is the app's own)
    expect(m.fetcher.pauseSource().work()).toEqual([]);
  }, 40_000);
});
