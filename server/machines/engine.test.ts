import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error the helper is plain JavaScript, sent as it is to the other computer
import { FOLDERS, answer, clean, download, gfxOf, installSteps, packagesFor, place, serverOf, sweep, system, unitFile, wanted } from './helper.mjs';
import { fetchesElsewhere } from '../../shared/local-media-fetch.js';
import { DISK_FOLDERS, MODEL_FOLDERS, RECIPES } from '../../shared/local-media-recipes.js';
import { helperFile } from './ssh.js';

interface Package { name: string; url: string; bytes: number; sha256: string }
interface List { python: string; comfy: Package & { version: string }; uv: Package & { version: string }; builds: Record<'amd' | 'nvidia', Package[]> }
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const LIST = JSON.parse(fs.readFileSync(new URL('./engine-lock.json', import.meta.url), 'utf8')) as List;

describe('what a set-up downloads', () => {
  it('names every file by a secure address, its size and its SHA-256', () => {
    for (const p of [LIST.uv, LIST.comfy, ...LIST.builds.amd, ...LIST.builds.nvidia]) { expect(p.url).toMatch(/^https:\/\//); expect(p.sha256).toMatch(/^[0-9a-f]{64}$/); expect(p.bytes).toBeGreaterThan(500); }
    expect(LIST.comfy.url).toMatch(/\/[0-9a-f]{40}$/); // a commit, which can't be moved as a version's name can
    for (const list of Object.values(LIST.builds)) expect(new Set(list.map((p) => p.name)).size).toBe(list.length);
  });
  it('travels inside the helper, whose own name says which one it is', () => {
    const { source, hash } = helperFile();
    expect(source).toContain(LIST.comfy.sha256); expect(source).not.toMatch(/^const ENGINE = null;$/m); expect(hash).toBe(sha(source).slice(0, 12));
  });
  it('takes one AMD card’s kernels, never every card’s', () => {
    expect([gfxOf(120001), gfxOf(90010), gfxOf(110501), gfxOf(100302), gfxOf(0)]).toEqual(['gfx1201', 'gfx90a', 'gfx1151', 'gfx1032', undefined]);
    const devices = (card: object) => (packagesFor(card, LIST) as Package[]).map((p) => p.name).filter((n) => n.includes('-device-'));
    expect(devices({ build: 'amd', gfx: 'gfx1201' })).toEqual(['rocm-sdk-device-gfx1201']); expect(devices({ build: 'nvidia' })).toEqual([]);
    expect((packagesFor({ build: 'amd', gfx: 'gfx1201' }, LIST) as Package[]).map((p) => p.name)).toEqual(expect.arrayContaining(['torch', 'torchvision', 'rocm-sdk-core', 'rocm-sdk-libraries']));
  });
  it('puts the packages in from the checked files only, with Python’s own installer', () => {
    const [first, second] = installSteps(['/x/a.whl', '/x/b.whl']) as string[][];
    expect(first).toEqual(['-m', 'ensurepip']); expect(second!.slice(0, 2)).toEqual(['-m', 'pip']); // not uv: it refuses AMD's "amdclang++"
    for (const flag of ['--isolated', '--no-deps', '--no-index']) expect(second).toContain(flag);
    expect(second!.slice(-2)).toEqual(['/x/a.whl', '/x/b.whl']);
  });
  it('knows ComfyUI’s folders as Creative Studio does', () => { expect(FOLDERS).toEqual(MODEL_FOLDERS.filter((f) => !DISK_FOLDERS.includes(f))); });
});

describe('ComfyUI on another computer', () => {
  let dir: string, sent: Array<{ url: string; range?: string }>, serve: (from: number) => Response, ran: string[]; const was = { ...(place as object) }, real = system.run as unknown;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-engine-')); sent = []; ran = [];
    Object.assign(place, { root: path.join(dir, 'comfyui'), units: path.join(dir, 'units'), waitMs: 1, list: LIST, fetch: (url: string, o: { headers: Record<string, string> }) => { const range = o.headers.range; sent.push({ url, ...(range ? { range } : {}) }); return Promise.resolve(serve(Number(/\d+/.exec(range ?? '0')![0]))); } });
    system.run = (file: string, args: string[]) => { ran.push([file, ...args].join(' ')); return Promise.resolve({ ok: true, code: 0, out: '', err: '' }); };
  });
  afterEach(() => { Object.assign(place, was); system.run = real; fs.rmSync(dir, { recursive: true, force: true }); });
  const body = Buffer.from('0123456789'.repeat(50)), file = { url: 'https://example.test/m', bytes: body.length, sha256: sha(body) }, to = () => path.join(dir, 'm.safetensors');

  it('is one of the services it knows, whoever set it up', () => {
    expect(serverOf(['/home/me/.local/share/lattice-aspect/comfyui/venv/bin/python', '/home/me/.local/share/lattice-aspect/comfyui/app/main.py', '--listen', '127.0.0.1', '--port', '8188'])).toEqual({ kind: 'comfyui', port: 8188, healthPath: '/system_stats' });
    expect(serverOf(['/usr/bin/python3', '/home/me/ComfyUI/main.py'])).toMatchObject({ kind: 'comfyui', port: 8188 });
    for (const other of [['/usr/bin/python3', '/home/me/app/main.py'], ['/usr/bin/python3', '/srv/comfyui/tools/clean.py']]) expect(serverOf(other)).toBeUndefined();
  });
  it('goes on with a download from where it stopped, and keeps only the listed file', async () => {
    let cut = 200;
    serve = (from) => { const end = Math.min(body.length, from + cut); cut = body.length; return new Response(body.subarray(from, end), { status: from ? 206 : 200 }); };
    const seen: number[] = []; await download(file, to(), (n: number) => seen.push(n));
    expect(sent.map((s) => s.range)).toEqual([undefined, 'bytes=200-']); expect(fs.readFileSync(to())).toEqual(body); expect(seen.at(-1)).toBe(body.length); expect(fs.existsSync(`${to()}.part`)).toBe(false);
    await download(file, to()); expect(sent).toHaveLength(2); // it is there: nothing is asked for again
  });
  it('starts over when the server can’t go on, and deletes a file that is not the listed one', async () => {
    fs.writeFileSync(`${to()}.part`, body.subarray(0, 100)); serve = () => new Response(body, { status: 200 });
    await download(file, to()); expect(fs.readFileSync(to())).toEqual(body); fs.rmSync(to());
    serve = () => new Response(Buffer.from('x'.repeat(body.length)));
    await expect(download(file, to())).rejects.toThrow(/not the file Lattice Aspect expects/); expect(fs.readdirSync(dir).filter((f) => f.startsWith('m.'))).toEqual([]);
    serve = () => new Response(Buffer.concat([body, body])); await expect(download(file, to())).rejects.toThrow(/not the file/);
    sent = []; serve = () => new Response('', { status: 404 }); await expect(download(file, to())).rejects.toThrow(/not there to download any more/); expect(sent).toHaveLength(1);
    sent = []; serve = () => new Response('', { status: 503 }); await expect(download(file, to())).rejects.toThrow(/HTTP 503/); expect(sent).toHaveLength(6);
  });
  it('takes model files by a fixed form only: Hugging Face, one commit, ComfyUI’s own folders', () => {
    const f = { name: 'a.safetensors', folder: 'vae', bytes: 5, sha256: 'a'.repeat(64), repo: 'Comfy-Org/x', commit: 'b'.repeat(40), path: 'split files/vae/a.safetensors' };
    expect(wanted([f])).toEqual([{ name: f.name, folder: 'vae', bytes: 5, sha256: f.sha256, url: `https://huggingface.co/Comfy-Org/x/resolve/${f.commit}/split%20files/vae/a.safetensors` }]);
    for (const bad of [{ name: '../a' }, { name: '.bashrc' }, { name: 'b.safetensors' }, { folder: 'custom_nodes' }, { folder: '..' }, { path: '../a.safetensors' }, { path: 'x/../a.safetensors' }, { repo: 'x' }, { repo: 'a/b/c' }, { repo: '../..' }, { commit: 'main' }, { sha256: undefined }, { bytes: 1.5 }, { bytes: 0 }, { bytes: 1e12 }]) expect(() => wanted([{ ...f, ...bad }]) as unknown, JSON.stringify(bad)).toThrow(/not model files/);
    for (const bad of [undefined, [], Array(17).fill(f)]) expect(() => wanted(bad) as unknown).toThrow(/not model files/);
  });
  it('can send every shipped model file it is offered (one with a sign-in, a name of ours or a folder of its own is not)', () => {
    const files = RECIPES.flatMap((r) => [r, ...(r.variants ?? [])]).flatMap((r) => r.files).filter(fetchesElsewhere); expect(files.length).toBeGreaterThan(5);
    for (const f of files) expect(() => wanted([{ name: f.name, folder: f.folder, bytes: f.bytes, sha256: f.sha256 ?? 'c'.repeat(64), ...f.source }]) as unknown, f.name).not.toThrow();
  });
  it('listens on this computer only, has a memory limit, and never starts by itself', () => {
    const unit = unitFile({ ROCR_VISIBLE_DEVICES: 'GPU-0b8dc0d444c438e1' }) as string;
    expect(unit).toMatch(/main\.py --listen 127\.0\.0\.1 --port 8188 .*--offline --disable-all-custom-nodes$/m); expect(unit).toContain('MemoryMax=85%'); expect(unit).toContain('Environment=ROCR_VISIBLE_DEVICES=GPU-0b8dc0d444c438e1');
    expect(unit).not.toMatch(/\[Install\]|WantedBy|Restart=(?!no)/); expect(serverOf(/^ExecStart=(.*)$/m.exec(unit)![1]!.replaceAll('\\', '/').split(' '))).toMatchObject({ kind: 'comfyui', port: 8188 });
  });
  it('deletes delivered results by name, and nothing outside its own folders', () => {
    const files = path.join(dir, 'comfyui', 'files'), put = (...p: string[]) => { const f = path.join(files, ...p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); return f; };
    const made = put('output', 'studio', 'a_00001_.png'), other = put('output', 'studio', 'b_00001_.png'), model = put('models', 'vae', 'v.safetensors'), pic = put('input', 'studio-inputs', `${'d'.repeat(64)}.png`), mine = put('input', 'mine.png'), outside = path.join(dir, 'secret.txt'); fs.writeFileSync(outside, 'x');
    const f = (filename: string, subfolder = 'studio', type = 'output') => ({ filename, subfolder, type });
    expect(clean({ files: [f('a_00001_.png'), f('v.safetensors', '../models/vae'), f('v.safetensors', 'vae', 'models'), f('../../../secret.txt'), f('secret.txt', '../../..'), null, f('gone.png')], inputs: [`${'d'.repeat(64)}.png`, '../mine.png', 'mine.png'] })).toEqual({ gone: 2 });
    expect([made, other, model, pic, mine, outside].map((x) => fs.existsSync(x))).toEqual([false, true, true, false, true, true]);
    sweep(Date.now() + 23 * 3_600_000); expect(fs.existsSync(other)).toBe(true); sweep(Date.now() + 25 * 3_600_000); expect([other, model].map((x) => fs.existsSync(x))).toEqual([false, true]);
  });
  it('downloads models only once ComfyUI is set up, as a job of its own with a time limit', async () => {
    const q = { do: 'engine-models', files: [{ name: 'a.safetensors', folder: 'vae', bytes: 5, sha256: 'a'.repeat(64), repo: 'Comfy-Org/x', commit: 'b'.repeat(40), path: 'a.safetensors' }] };
    await expect(answer(q)).rejects.toThrow(/not set up here yet/); expect(ran.some((r) => r.startsWith('systemd-run'))).toBe(false);
    fs.mkdirSync(place.root as string, { recursive: true }); fs.writeFileSync(path.join(place.root as string, 'installed.json'), '{"version":"0.1.0"}');
    expect(await answer(q)).toMatchObject({ state: 'ready', version: '0.1.0', outdated: true, job: { kind: 'models', state: 'working' }, models: [] });
    expect(ran.find((r) => r.startsWith('systemd-run'))).toMatch(/--unit=lattice-comfyui-job\.service --collect -p RuntimeMaxSec=6h .* job$/);
  });
});
