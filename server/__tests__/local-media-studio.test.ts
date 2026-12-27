import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { promisify } from 'node:util';
import { execFile, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, call, NO_PAGE_KEY, pageCookieOf } from './helpers.js';
import { pickedPicture, readPicture } from '../local-media/picture.js';
import { LocalMedia } from '../local-media/service.js';
import { missingText, objectInfoList, rangeOf } from '../local-media/studio.js';
import { isLink, type ApiGraph } from '../../shared/local-media-generate.js';
import { RECIPES, matchFiles, recipeGraph, recipeProblems, shownValues, sizeOf, studioValues, type StudioValues } from '../../shared/local-media-recipes.js';
import { MINIMAX_H3_T2V as H3 } from '../../shared/local-media-recipe-h3.js';
import { Z_IMAGE_TURBO as Z } from '../../shared/local-media-recipe-zimage.js';
import { NO_COMFY_TEXT, plainFailure, type StudioItem, type StudioReport } from '../../shared/local-media-studio.js';

/**
 * Creative Studio (2026-11-22). Every ComfyUI here is the stand-in Node script (fixtures/fake-comfyui.cjs) run in place of
 * python.exe on a free port: it lists the model files it is told to (STANDIN_MODELS), runs nothing, writes a few bytes where
 * ComfyUI would write a video, and ends itself within 20 s; each test ends what it started. No real ComfyUI, model or GPU is
 * used, and nothing under the owner's folders is touched.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const COMFY = path.join(here, 'fixtures', 'fake-comfyui.cjs');
const children: ChildProcess[] = [];
const dirs: string[] = [];
const services: LocalMedia[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterEach(async () => {
  for (const s of services.splice(0)) await s.shutdown().catch(() => undefined);
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) { try { c.kill(); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a log still open: left for the OS */ } }
});

const write = (file: string, text = '') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const ALL_FILES = Object.fromEntries(['diffusion_models', 'text_encoders', 'vae', 'loras'].map((folder) => [folder, H3.files.filter((f) => f.folder === folder).map((f) => f.name)]));

function sandbox() {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'lms-'));
  dirs.push(dir);
  const root = path.join(dir, 'ComfyUI_windows_portable');
  write(path.join(root, 'python_embeded', 'python.exe'), 'not a real python');
  write(path.join(root, 'ComfyUI', 'main.py'), '# stand-in main.py\n');
  fs.mkdirSync(path.join(root, 'ComfyUI', 'comfy'), { recursive: true });
  write(path.join(root, 'ComfyUI', 'comfyui_version.py'), '__version__ = "0.42.1"\n');
  // ComfyUI-Manager's package where the owner's 0.42.1 build has it, so a new profile has the Manager on (2026-11-23)
  write(path.join(root, 'python_embeded', 'Lib', 'site-packages', 'comfyui_manager', '__init__.py'), '# stand-in\n');
  return { dir, data: path.join(dir, 'data'), root };
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
}

/** The stand-in, run by node with the argument list a profile builds, told which model files it has and how runs go. */
const standinWith = (env: Record<string, string> = {}) => (command: string, args: string[], options: SpawnOptions) => {
  const c = nodeSpawn(process.execPath, [COMFY, ...args], { ...options, env: { ...options.env, STANDIN_MODE: 'ok', STANDIN_LIFE_MS: '20000', STANDIN_MODELS: JSON.stringify(ALL_FILES), ...env } });
  children.push(c);
  return c;
};

async function media(s: ReturnType<typeof sandbox>, env: Record<string, string> = {}, more: Partial<ConstructorParameters<typeof LocalMedia>[0]> = {}) {
  const m = new LocalMedia({ dataDir: s.data, spawn: standinWith(env), pollMs: 100, graceMs: 500, guardEveryMs: 60_000, followEveryMs: 50, commandLineOf: async () => null, quickPorts: [await freePort()], ...more });
  services.push(m);
  return m;
}

async function until<T>(what: string, fn: () => T | undefined | false, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(40);
  }
}
const ended = (m: LocalMedia) => until('the attempt to end', () => { const c = m.studio.report().current; return c && !['preparing', 'running'].includes(c.state) ? c : undefined; });
const standinCalls = async (port: number) => (await fetch(`http://127.0.0.1:${port}/standin/calls`)).json() as Promise<{ prompts: Array<{ prompt: ApiGraph }>; interrupts: unknown[]; queue: unknown[]; models?: number }>;
const VALUES: StudioValues = { prompt: 'A lighthouse on a basalt cliff at dusk, waves below.', seconds: 3, shape: 'wide', size: 'draft', seed: 1234 };
const links = (g: ApiGraph) => Object.entries(g).flatMap(([id, n]) => Object.entries(n.inputs).filter(([, v]) => isLink(v)).map(([k, v]) => `${id}.${k}=${JSON.stringify(v)}`)).sort();

describe('recipes: data only, held to the format, the graph set with values', () => {
  it('every shipped recipe passes the format; MiniMax H3 needs its five files and exposes the brief\'s controls', () => {
    for (const r of RECIPES) expect([r.id, recipeProblems(r)]).toEqual([r.id, []]);
    expect(H3.files.map((f) => [f.folder, f.name, f.bytes])).toEqual([
      ['diffusion_models', 'minimax_h3_fl2va_pruned_fp8_scaled.safetensors', 20_958_205_608], ['text_encoders', 'qwen3vl_32b_minimax_h3_int8_convrot.safetensors', 27_141_342_152],
      ['vae', 'minimax_h3_video_vae_fp16.safetensors', 5_207_808_496], ['vae', 'minimax_h3_audio_vae_fp32.safetensors', 605_254_808], ['loras', 'minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors', 1_956_193_000],
    ]);
    expect(H3.controls.map((c) => `${c.id}:${c.kind}`)).toEqual(['prompt:prompt', 'seconds:range', 'shape:choice', 'size:choice', 'seed:seed']);
    // a recipe whose control points at a link or a missing input is refused by the format
    const broken = { ...H3, controls: [...H3.controls, { id: 'x', kind: 'seed' as const, label: 'X', at: { node: '11', input: 'clip' } }] };
    expect(recipeProblems(broken)).toEqual(['', 'variant small-16gb: '].map((where) => `${where}the seed: node 11's "clip" is a link, not a value`));
    expect(recipeProblems({ ...H3, files: [{ ...H3.files[0]!, name: 'other.safetensors', source: undefined }] })).toEqual(['other.safetensors: node 1\'s "unet_name" names minimax_h3_fl2va_pruned_fp8_scaled.safetensors instead']);
  });

  it('sets each value at its place in its own type, names files as ComfyUI lists them, and leaves links and the recipe untouched', () => {
    const before = JSON.stringify(H3.graph);
    const { graph, settings } = recipeGraph(H3, VALUES, { 'minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors': 'h3\\minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors' });
    expect(JSON.stringify(H3.graph)).toBe(before);
    expect(graph['11']!.inputs.prompt).toBe(VALUES.prompt);
    expect(graph['9']!.inputs).toEqual({ value: 3 });
    expect(graph['15']!.inputs).toEqual({ noise_seed: 1234 });
    expect(graph['8']!.inputs).toEqual({ aspect_ratio: '16:9 (Widescreen)', megapixels: 0.2, multiple: 24 });
    expect(graph['2']!.inputs.lora_name).toBe('h3\\minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors');
    expect(links(graph)).toEqual(links(H3.graph));
    const changed = new Set(['11', '9', '15', '8', '2']);
    for (const [id, n] of Object.entries(graph)) if (!changed.has(id)) expect([id, n]).toEqual([id, H3.graph[id]]);
    expect(settings.map((s) => `${s.node}.${s.input}`)).toEqual(['11.prompt', '9.value', '8.aspect_ratio', '8.megapixels', '15.noise_seed', '2.lora_name']);
    const tall = recipeGraph(H3, { ...VALUES, shape: 'tall', size: 'large' }).graph;
    expect(tall['8']!.inputs).toEqual({ aspect_ratio: '9:16 (Portrait Widescreen)', megapixels: 0.9, multiple: 24 });
  });

  it('refuses values outside the controls in one sentence; a seed left out gets a new one; the frame and the words shown', () => {
    const refused = (v: Partial<StudioValues>) => { const r = studioValues(H3, { ...VALUES, ...v }); return 'problem' in r ? r.problem : 'accepted'; };
    expect(refused({ prompt: '   ' })).toBe('Describe what you want first.');
    expect(refused({ prompt: 'x'.repeat(6001) })).toBe('The description is longer than 6,000 characters.');
    expect(refused({ seconds: 16 })).toBe('Length must be from 2 to 15 s.');
    expect(refused({ seconds: 2.5 })).toBe('Length must be from 2 to 15 s.');
    expect(refused({ seconds: '5' as never })).toBe('Length must be from 2 to 15 s.');
    expect(refused({ shape: 'round' })).toBe('Shape must be one of Wide, Tall, Square.');
    expect(refused({ seed: -1 })).toMatch(/^Seed must be a whole number from 0 to/);
    expect(refused({ seed: 1.5 })).toMatch(/^Seed must be a whole number/);
    const noSeed = studioValues(H3, { prompt: ' a fox ' });
    expect(noSeed).toMatchObject({ values: { prompt: 'a fox', seconds: 5, shape: 'wide', size: 'standard', seed: expect.any(Number) } });
    expect(() => recipeGraph(H3, { ...VALUES, seconds: 99 })).toThrow('Length must be from 2 to 15 s.');
    // ResolutionSelector's formula, each side floored to 16 by the model (the owner's draft came out 592 x 336)
    expect(sizeOf(H3, VALUES)).toEqual({ width: 592, height: 336 });
    expect(sizeOf(H3, { ...VALUES, size: 'standard' })).toEqual({ width: 864, height: 480 });
    expect(shownValues(H3, VALUES).map((s) => `${s.label}: ${s.value}`)).toEqual(['Length: 3 s', 'Shape: Wide · 16:9', 'Size: Draft', 'Seed: 1234', 'Pixels: 592 × 336']);
  });

  it('readiness by what ComfyUI lists: ready, one missing, a file in a subfolder, a folder it could not list', () => {
    expect(matchFiles(H3, ALL_FILES)).toMatchObject({ readiness: 'ready', missing: [] });
    const noLora = matchFiles(H3, { ...ALL_FILES, loras: [] });
    expect([noLora.readiness, noLora.missing.map((f) => f.name)]).toEqual(['missing', ['minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors']]);
    const sub = matchFiles(H3, { ...ALL_FILES, vae: ['MiniMax/minimax_h3_video_vae_fp16.safetensors', 'h3\\MINIMAX_H3_AUDIO_VAE_FP32.safetensors'] });
    expect(sub.readiness).toBe('ready');
    expect(sub.found['minimax_h3_video_vae_fp16.safetensors']).toBe('MiniMax/minimax_h3_video_vae_fp16.safetensors');
    expect(matchFiles(H3, { ...ALL_FILES, vae: null }).readiness).toBe('unknown');
    expect(matchFiles(H3, { ...ALL_FILES, vae: null, loras: [] }).readiness).toBe('missing');
    expect(missingText(H3, noLora.missing)).toBe('ComfyUI does not have 1 of the files MiniMax H3 needs: minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors (the turbo LoRA, in loras). Nothing was sent.');
    // a loader's own list, in the older and the newer form
    expect(objectInfoList({ VAELoader: { input: { required: { vae_name: [['a.safetensors', 'b.safetensors'], {}] } } } }, 'VAELoader', 'vae_name')).toEqual(['a.safetensors', 'b.safetensors']);
    expect(objectInfoList({ VAELoader: { input: { required: { vae_name: ['COMBO', { options: ['c.safetensors'] }] } } } }, 'VAELoader', 'vae_name')).toEqual(['c.safetensors']);
    expect(objectInfoList({}, 'VAELoader', 'vae_name')).toBeUndefined();
  });

  it('a failure in plain words, ComfyUI\'s own kept; byte ranges', () => {
    expect(plainFailure('MiniMaxH3ImageToVideo (node 11) failed: torch.OutOfMemoryError: HIP out of memory. Tried to allocate 2.00 GiB')).toMatchObject({ headline: 'The graphics card ran out of memory.', advice: expect.stringMatching(/shorter length or a smaller size/) });
    const low = 'Windows has 2.0 GiB left before its commit limit, below the 4.0 GiB memory floor. Nothing was sent to ComfyUI.';
    expect(plainFailure(low)).toMatchObject({ headline: low, serverAction: 'memory', advice: expect.stringContaining('H3 settings') });
    expect(plainFailure('The memory guard ended ComfyUI. Windows had 1.0 GiB left before its commit limit.').serverAction).toBe('memory');
    expect(plainFailure('DefaultCPUAllocator: not enough memory')).toMatchObject({ headline: expect.stringContaining('system memory'), serverAction: 'memory' });
    const readError = 'SamplerCustomAdvanced (node 19) failed: RuntimeError: hostbuf_file_reader_read failed';
    expect(plainFailure('xfer_file_read_at: GetOverlappedResult failed error=1450').serverAction).toBe('memory');
    expect(plainFailure('Unrelated device error=1450').serverAction).toBeUndefined();
    expect(plainFailure(readError).advice).toContain('Reduce overlapping transfers');
    expect(plainFailure(readError)).toMatchObject({ headline: expect.stringContaining('reading the model from disk'), advice: expect.stringContaining('try again'), own: readError });
    expect(plainFailure("ComfyUI refused the workflow: Prompt outputs failed validation LoraLoaderModelOnly (node 2): Value not in list: lora_name: 'x.safetensors' not in []").headline).toBe('ComfyUI does not have x.safetensors.');
    expect(plainFailure('VAEDecode (node 20) failed: RuntimeError: HIP error: invalid device function').headline).toBe('ComfyUI stopped at VAEDecode: HIP error: invalid device function');
    expect(plainFailure('ComfyUI ended with exit code 3 before it answered /system_stats on 127.0.0.1:8188.')).toMatchObject({ headline: 'ComfyUI did not start.', advice: 'Its log on the Servers tab says why.' });
    expect([rangeOf('bytes=0-9', 100), rangeOf('bytes=90-', 100), rangeOf('bytes=-10', 100), rangeOf('bytes=100-', 100), rangeOf('items=1-2', 100), rangeOf(undefined, 100)]).toEqual([{ start: 0, end: 9 }, { start: 90, end: 99 }, { start: 90, end: 99 }, 'unsatisfiable', undefined, undefined]);
  });
});

describe('Z-Image Turbo, the first picture recipe', () => {
  const ZV: StudioValues = { prompt: 'A red fox in fresh snow at sunrise.', shape: 'square', size: 'standard', seed: 4321 };

  it('makes a picture from three files, each with its folder, size, SHA-256 and pinned source; its controls are a description, a shape, a size and a seed', () => {
    expect(RECIPES.map((r) => r.id)).toEqual(['minimax-h3-t2v', 'z-image-turbo', 'wan-22-5b-t2v', 'ltx-23-t2v', 'kandinsky-6-lite-t2v', 'ltx-25-t2v', 'fasth3-t2v']);
    expect(recipeProblems(Z)).toEqual([]);
    expect([Z.kind, Z.model, Z.name]).toEqual(['image', 'Z-Image Turbo', 'Z-Image Turbo · text to image']);
    expect(Z.files.map((f) => [f.folder, f.name, f.bytes, f.sha256, f.source?.path])).toEqual([
      ['diffusion_models', 'z_image_turbo_bf16.safetensors', 12_309_866_400, '2407613050b809ffdff18a4ac99af83ea6b95443ecebdf80e064a79c825574a6', 'split_files/diffusion_models/z_image_turbo_bf16.safetensors'],
      ['text_encoders', 'qwen_3_4b.safetensors', 8_044_982_048, '6c671498573ac2f7a5501502ccce8d2b08ea6ca2f661c458e708f36b36edfc5a', 'split_files/text_encoders/qwen_3_4b.safetensors'],
      ['vae', 'ae.safetensors', 335_304_388, 'afc8e28272cd15db3919bacdb6918ce9c1ed22e96cb12c4d5ed0fba823529e38', 'split_files/vae/ae.safetensors'],
    ]);
    for (const f of Z.files) expect(f.source).toMatchObject({ repo: 'Comfy-Org/Z-Image-Turbo', commit: '6fc90a3b1b653e935a0d175e260736de25b84df5' });
    expect(Z.publisher).toMatchObject({ repo: 'Comfy-Org/Z-Image-Turbo', url: 'https://huggingface.co/Comfy-Org/Z-Image-Turbo', licence: 'Apache License 2.0' });
    expect(Z.controls.map((c) => `${c.id}:${c.kind}`)).toEqual(['prompt:prompt', 'shape:choice', 'size:choice', 'seed:seed']);
    // the format holds a file's source to a pinned commit and a plain path ending in its name, and its hash to lower-case hex
    const f0 = Z.files[0]!;
    const withFile = (more: Partial<typeof f0>) => recipeProblems({ ...Z, files: [{ ...f0, ...more }, ...Z.files.slice(1)] });
    expect(withFile({ source: { ...f0.source!, commit: 'main' } })).toEqual(['z_image_turbo_bf16.safetensors: its commit is not a full 40-digit commit']);
    expect(withFile({ source: { ...f0.source!, path: 'split_files/../z_image_turbo_bf16.safetensors' } })).toEqual(['z_image_turbo_bf16.safetensors: its path "split_files/../z_image_turbo_bf16.safetensors" is not a plain path ending in its name']);
    expect(withFile({ source: { ...f0.source!, path: 'split_files/other.safetensors' } })).toHaveLength(1);
    expect(withFile({ source: { ...f0.source!, repo: 'no-owner' } })).toEqual(['z_image_turbo_bf16.safetensors: its repository "no-owner" is not owner/name']);
    expect(withFile({ sha256: f0.sha256!.toUpperCase() })).toEqual(['z_image_turbo_bf16.safetensors: its SHA-256 is not 64 lower-case hex digits']);
    expect(withFile({ bytes: 1.5 })).toEqual(['z_image_turbo_bf16.safetensors: its size is not a whole number of bytes']);
  });

  it('sets the description, the shape, the size and the seed in their own types; 8 steps at cfg 1, the links and the recipe untouched', () => {
    const before = JSON.stringify(Z.graph);
    const { graph, settings } = recipeGraph(Z, ZV, { 'ae.safetensors': 'flux\\ae.safetensors' });
    expect(JSON.stringify(Z.graph)).toBe(before);
    expect(graph['5']!.inputs).toEqual({ text: ZV.prompt, clip: ['3', 0] });
    expect(graph['7']!.inputs).toEqual({ aspect_ratio: '1:1 (Square)', megapixels: 1, multiple: 16 });
    expect(graph['9']!.inputs).toEqual({ seed: 4321, steps: 8, cfg: 1, sampler_name: 'res_multistep', scheduler: 'simple', denoise: 1, model: ['2', 0], positive: ['5', 0], negative: ['6', 0], latent_image: ['8', 0] });
    expect(graph['4']!.inputs.vae_name).toBe('flux\\ae.safetensors');
    // as ComfyUI 0.42.1's own API form of the template writes it, its optional sampling input included
    expect(graph['2']!.inputs).toEqual({ shift: 3, sampling: 'flow', model: ['1', 0] });
    expect(Object.values(graph).map((n) => n.class_type).sort()).toEqual(['CLIPLoader', 'CLIPTextEncode', 'ConditioningZeroOut', 'EmptySD3LatentImage', 'KSampler', 'ModelSamplingAuraFlow', 'ResolutionSelector', 'SaveImage', 'UNETLoader', 'VAEDecode', 'VAELoader']);
    expect(graph['3']!.inputs).toEqual({ clip_name: 'qwen_3_4b.safetensors', type: 'lumina2', device: 'default' });
    expect(graph['11']!.inputs).toEqual({ filename_prefix: 'studio/Z_Image_Turbo', images: ['10', 0] });
    expect(links(graph)).toEqual(links(Z.graph));
    const changed = new Set(['5', '7', '9', '4']);
    for (const [id, n] of Object.entries(graph)) if (!changed.has(id)) expect([id, n]).toEqual([id, Z.graph[id]]);
    expect(settings.map((s) => `${s.node}.${s.input}=${JSON.stringify(s.value)}`)).toEqual(['5.text="A red fox in fresh snow at sunrise."', '7.aspect_ratio="1:1 (Square)"', '7.megapixels=1', '9.seed=4321', '4.vae_name="flux\\\\ae.safetensors"']);
    const wide = recipeGraph(Z, { ...ZV, shape: 'wide', size: 'large' }).graph;
    expect(wide['7']!.inputs).toEqual({ aspect_ratio: '16:9 (Widescreen)', megapixels: 2, multiple: 16 });
    expect(typeof wide['7']!.inputs.megapixels).toBe('number');
    // a seed left out gets a new one; the defaults are a square at the template's 1024 x 1024
    expect(studioValues(Z, { prompt: ' a fox ' })).toMatchObject({ values: { prompt: 'a fox', shape: 'square', size: 'standard', seed: expect.any(Number) } });
    expect('problem' in studioValues(Z, { ...ZV, size: 'huge' }) && studioValues(Z, { ...ZV, size: 'huge' })).toMatchObject({ problem: 'Size must be one of Draft, Standard, Large.' });
  });

  it('the frame each choice makes (ResolutionSelector\'s formula, a multiple of 16) and the words shown', () => {
    const at = (shape: string, size: string) => { const s = sizeOf(Z, { ...ZV, shape, size })!; return `${s.width}x${s.height}`; };
    expect([at('square', 'draft'), at('square', 'standard'), at('square', 'large')]).toEqual(['720x720', '1024x1024', '1456x1456']);
    expect([at('wide', 'draft'), at('wide', 'standard'), at('wide', 'large')]).toEqual(['960x544', '1360x768', '1936x1088']);
    expect([at('tall', 'standard'), at('tall', 'large')]).toEqual(['768x1360', '1088x1936']);
    for (const shape of ['square', 'wide', 'tall']) for (const size of ['draft', 'standard', 'large']) { const s = sizeOf(Z, { ...ZV, shape, size })!; expect([s.width % 16, s.height % 16]).toEqual([0, 0]); }
    expect(shownValues(Z, ZV).map((s) => `${s.label}: ${s.value}`)).toEqual(['Shape: Square · 1:1', 'Size: Standard', 'Seed: 4321', 'Pixels: 1024 × 1024']);
  });

  it('readiness by what ComfyUI lists: ready with its three files, one missing by name, a file in a subfolder', () => {
    const listed = { diffusion_models: ['z_image_turbo_bf16.safetensors', ...ALL_FILES.diffusion_models!], text_encoders: ['qwen_3_4b.safetensors'], vae: ['ae.safetensors'] };
    expect(matchFiles(Z, listed)).toMatchObject({ readiness: 'ready', missing: [] });
    const noVae = matchFiles(Z, { ...listed, vae: ['minimax_h3_video_vae_fp16.safetensors'] });
    expect([noVae.readiness, noVae.missing.map((f) => f.name)]).toEqual(['missing', ['ae.safetensors']]);
    expect(missingText(Z, noVae.missing)).toBe('ComfyUI does not have 1 of the files Z-Image Turbo needs: ae.safetensors (the VAE, in vae). Nothing was sent.');
    expect(matchFiles(Z, { ...listed, text_encoders: ['zimage\\qwen_3_4b.safetensors'] }).found['qwen_3_4b.safetensors']).toBe('zimage\\qwen_3_4b.safetensors');
    // H3's files alone are not Z-Image's
    expect(matchFiles(Z, ALL_FILES).readiness).toBe('missing');
  });
});

describe('the Studio against the stand-in ComfyUI', () => {
  it('nothing set up: says so in one sentence, and Create starts nothing', async () => {
    const s = sandbox();
    const m = await media(s);
    const r = m.studio.report();
    expect(r.comfy).toEqual({ state: 'none' });
    expect(r.recipes.map((x) => `${x.recipe.id} ${x.readiness}`)).toEqual(['minimax-h3-t2v no-comfyui', 'z-image-turbo no-comfyui', 'wan-22-5b-t2v no-comfyui', 'ltx-23-t2v no-comfyui', 'kandinsky-6-lite-t2v no-comfyui', 'ltx-25-t2v no-comfyui', 'fasth3-t2v no-comfyui']);
    expect(r.recipes[0]!.recipe).not.toHaveProperty('graph');
    await expect(m.studio.create({ recipe: H3.id, values: VALUES })).rejects.toThrow(NO_COMFY_TEXT);
    await expect(m.studio.create({ recipe: 'nope', values: VALUES })).rejects.toThrow('Choose a model.');
    expect(children).toHaveLength(0);
    expect(fs.existsSync(path.join(s.data, 'local-media'))).toBe(false);
  });

  it('one press: no profile yet, so Create makes one (dynamic VRAM, disk offload and ComfyUI-Manager on), starts ComfyUI, checks its files, sends the recipe and lists the result', async () => {
    const s = sandbox();
    const m = await media(s, {}, { availableCommit: () => 2 * 1024 ** 3 });
    const inst = (await m.addInstalls({ folder: s.root })).added[0]!.install;
    const before = m.studio.report();
    expect(before.comfy).toEqual({ state: 'stopped', newProfile: true });
    expect(before.recipes[0]).toMatchObject({ readiness: 'unknown', note: 'Lattice Aspect asks ComfyUI which model files it has once it runs: Create starts it first.' });
    const first = await m.studio.create({ recipe: H3.id, values: VALUES });
    expect(first.commitWarning).toContain('2.0 GiB');
    expect(first).toMatchObject({ state: 'preparing', phase: 'starting', recipeName: 'MiniMax H3 · text to video', prompt: VALUES.prompt, profileName: 'ComfyUI' });
    const p = m.report().profiles[0]!;
    expect(p.profile).toMatchObject({ name: 'ComfyUI', install: inst.id, memory: ['dynamic-vram', 'fast-disk', 'disable-pinned-memory'], manager: true });
    expect(['starting', 'running']).toContain(m.studio.report().comfy.state);
    const done = await ended(m);
    expect(done).toMatchObject({ id: first.id, state: 'done', recipe: H3.id, kind: 'video', values: VALUES, profileName: 'ComfyUI' });
    const file = path.join(s.root, 'ComfyUI', 'output', 'studio', 'MiniMax_H3_00001.mp4');
    expect(done.files).toEqual([{ kind: 'video', filename: 'MiniMax_H3_00001.mp4', path: file, folder: path.dirname(file), url: `/api/local-media/studio/results/${first.id}/file?i=0` }]);
    expect(fs.existsSync(file)).toBe(true);
    // two hours, not the Generate tab's 20 minutes: a clip on a 16 GB card can take longer than those (2026-12-27)
    expect(m.generate.getRun(first.id)).toMatchObject({ limitMin: 120 });
    // ComfyUI got the recipe's graph with the values set and every link as the recipe has it
    const got = (await standinCalls(p.profile.port)).prompts[0]!.prompt;
    expect([got['11']!.inputs.prompt, got['9']!.inputs.value, got['15']!.inputs.noise_seed, got['8']!.inputs.megapixels]).toEqual([VALUES.prompt, 3, 1234, 0.2]);
    expect(links(got)).toEqual(links(H3.graph));
    const after = m.studio.report();
    expect(after.comfy).toMatchObject({ state: 'running', profile: 'ComfyUI', port: p.profile.port });
    expect(after.recipes[0]).toMatchObject({ readiness: 'ready', missing: [] });
    expect(after.results.map((x) => x.id)).toEqual([first.id]);
    // the Generate tab's list does not show it; the store keeps it beside its own last 20
    expect(m.generate.report().runs).toEqual([]);
    // a second, on the ComfyUI that now runs: newest first
    const second = await m.studio.create({ recipe: H3.id, values: { ...VALUES, prompt: 'A red fox in snow.', seed: 99 } });
    expect(second).toMatchObject({ state: 'preparing', phase: 'checking' });
    await until('the second result', () => m.studio.report().results.length === 2);
    expect(m.studio.report().results.map((x) => x.prompt)).toEqual(['A red fox in snow.', VALUES.prompt]);
    expect(m.report().profiles).toHaveLength(1);
  });

  it('a picture: Z-Image Turbo ready with its three files, its graph sent with the values set, the picture listed in the gallery beside a video', async () => {
    const s = sandbox();
    const both = { ...ALL_FILES, diffusion_models: [...ALL_FILES.diffusion_models!, 'z_image_turbo_bf16.safetensors'], text_encoders: [...ALL_FILES.text_encoders!, 'qwen_3_4b.safetensors'], vae: [...ALL_FILES.vae!, 'ae.safetensors'] };
    const m = await media(s, { STANDIN_MODELS: JSON.stringify(both) });
    await m.addInstalls({ folder: s.root });
    const video = await m.studio.create({ recipe: H3.id, values: VALUES });
    expect(await ended(m)).toMatchObject({ id: video.id, state: 'done', kind: 'video' });
    const listedNow = m.studio.report().recipes.map((x) => `${x.recipe.id} ${x.readiness}`);
    expect(listedNow).toEqual(['minimax-h3-t2v ready', 'z-image-turbo ready', 'ltx-23-t2v missing', 'wan-22-5b-t2v missing', 'kandinsky-6-lite-t2v missing', 'fasth3-t2v missing', 'ltx-25-t2v missing']); // the stand-in's card is a 32 GB AMD one, where LTX-2.3 was measured; LTX-2.5 is last because it has not been run on any card
    const zv: StudioValues = { prompt: 'A red fox in fresh snow at sunrise.', shape: 'wide', size: 'draft', seed: 7 };
    const pic = await m.studio.create({ recipe: Z.id, values: zv });
    expect(pic).toMatchObject({ state: 'preparing', phase: 'checking', recipeName: 'Z-Image Turbo · text to image', kind: 'image' });
    const done = await until('the picture', () => { const c = m.studio.report().current; return c?.id === pic.id && c.state === 'done' ? c : undefined; });
    // the stand-in numbers its files across runs, as ComfyUI does per prefix: the video was its first
    const file = path.join(s.root, 'ComfyUI', 'output', 'studio', 'Z_Image_Turbo_00002_.png');
    expect(done.files).toEqual([{ kind: 'image', filename: 'Z_Image_Turbo_00002_.png', path: file, folder: path.dirname(file), url: `/api/local-media/studio/results/${pic.id}/file?i=0` }]);
    expect(done.shown.map((x) => `${x.label}: ${x.value}`)).toEqual(['Shape: Wide · 16:9', 'Size: Draft', 'Seed: 7', 'Pixels: 960 × 544']);
    const port = m.report().profiles[0]!.profile.port;
    const got = (await standinCalls(port)).prompts[1]!.prompt;
    expect([got['5']!.inputs.text, got['7']!.inputs.aspect_ratio, got['7']!.inputs.megapixels, got['9']!.inputs.seed, got['9']!.inputs.steps, got['9']!.inputs.cfg]).toEqual([zv.prompt, '16:9 (Widescreen)', 0.5, 7, 8, 1]);
    expect(links(got)).toEqual(links(Z.graph));
    expect(m.studio.report().results.map((x) => `${x.kind} ${x.recipe}`)).toEqual(['image z-image-turbo', 'video minimax-h3-t2v']);
  });

  it('recognizes WebP by its bytes and refuses source files outside their folder or behind a directory link', () => {
    const s = sandbox();
    const bytes = Buffer.from('524946460400000057454250', 'hex');
    const outside = path.join(s.dir, 'outside', 'sample.png');
    fs.mkdirSync(path.dirname(outside));
    fs.writeFileSync(outside, bytes);
    expect(pickedPicture(bytes.toString('base64')).type).toBe('image/webp');
    expect(() => readPicture(s.root, outside)).toThrow(/outside its folder/);
    const link = path.join(s.root, 'linked-folder');
    fs.symlinkSync(path.dirname(outside), link, 'junction');
    expect(() => readPicture(s.root, path.join(link, 'sample.png'))).toThrow(/through a link/);
  });

  it('uploads only checked pictures, fits the selected frame, keeps the source across restart and reuses its exact bytes', async () => {
    const s = sandbox();
    const files = Object.fromEntries(Z.files.map(f => [f.folder, [f.name]]));
    const m = await media(s, { STANDIN_MODELS: JSON.stringify(files) });
    await m.addInstalls({ folder: s.root });
    const create = (picture: unknown, strength?: number) => m.studio.create({ recipe: Z.id, values: { prompt: 'Watercolour', seed: 42 }, picture, strength });
    await expect(create({ path: 'private.png' })).rejects.toThrow(/choose a picture/i);
    await expect(create({ bytes: Buffer.from('renamed.png').toString('base64') })).rejects.toThrow(/PNG, JPEG or WebP/);
    await expect(create({ bytes: Buffer.alloc(5_000_001).toString('base64') })).rejects.toThrow(/5 MB/);
    await expect(create(undefined, 0.5)).rejects.toThrow(/starting picture/);
    await expect(create({ result: '00000000' }, 2)).rejects.toThrow(/1% to 100%/);
    await expect(m.studio.create({ recipe: H3.id, values: VALUES, picture: {} })).rejects.toThrow(/does not take/);
    expect(m.report().profiles).toHaveLength(0);
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jfggAAAAASUVORK5CYII=', 'base64');
    const first = await create({ bytes: bytes.toString('base64') }, 0.35);
    const done = await ended(m);
    expect(done).toMatchObject({ id: first.id, state: 'done', picture: { strength: 0.35, url: '/api/local-media/studio/results/' + first.id + '/picture' } });
    const h = testApp();
    h.ctx.localMedia = m;
    expect((await call(h.app, 'GET', done.picture!.url, undefined, NO_PAGE_KEY)).status).toBe(403);
    const preview = await h.app.request('http://127.0.0.1:4871' + done.picture!.url, { headers: { cookie: pageCookieOf(h.ctx) } });
    expect(preview.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await preview.arrayBuffer())).toEqual(bytes);
    const saved = m.studio.savedPicture(first.id);
    expect(saved.bytes).toEqual(bytes);
    const port = m.report().profiles[0]!.profile.port;
    const graph = (await standinCalls(port)).prompts[0]!.prompt;
    expect(graph['12']).toMatchObject({ class_type: 'LoadImage', inputs: { image: 'studio-inputs/' + saved.name } });
    expect(graph['13']).toMatchObject({ class_type: 'ImageScale', inputs: { image: ['12', 0], width: ['7', 0], height: ['7', 1], crop: 'center' } });
    expect(graph['8']).toEqual({ class_type: 'VAEEncode', inputs: { pixels: ['13', 0], vae: ['4', 0] } });
    expect(graph['9']!.inputs).toMatchObject({ latent_image: ['8', 0], denoise: 0.35 });
    await create({ result: first.id });
    expect(await ended(m)).toMatchObject({ state: 'done', picture: { strength: 0.6 } });
    const runCheck = (...args: string[]) => promisify(execFile)(process.execPath, ['--import', 'tsx', path.resolve(here, '../../scripts/studio-picture-input-check.ts'), 'http://127.0.0.1:' + port, done.files[0]!.path!, ...args], { timeout: 20_000, windowsHide: true });
    const check = await runCheck();
    expect(check.stdout).toContain('Finished in ');
    expect(check.stdout).toContain('/view?filename=Z_Image_Turbo');
    const defaultGraph = (await standinCalls(port)).prompts.at(-1)!.prompt;
    expect(defaultGraph['5']!.inputs.text).toBe('A watercolour painting of a spaceship docked in a hangar.');
    expect(defaultGraph['9']!.inputs).toMatchObject({ denoise: 0.6, seed: 42 });
    await runCheck('--description', 'A charcoal drawing of the harbour.', '--strength', '0.3');
    const customGraph = (await standinCalls(port)).prompts.at(-1)!.prompt;
    expect(customGraph['5']!.inputs.text).toBe('A charcoal drawing of the harbour.');
    expect(customGraph['9']!.inputs).toMatchObject({ denoise: 0.3, seed: 42 });
    await m.shutdown();
    const again = await media(s, { STANDIN_MODELS: JSON.stringify(files) });
    expect(again.studio.savedPicture(first.id).bytes).toEqual(bytes);
    await again.studio.create({ recipe: Z.id, values: done.values, picture: { reuse: first.id }, strength: done.picture!.strength });
    expect(await ended(again)).toMatchObject({ state: 'done', picture: { strength: 0.35 } });
    const input = path.join(s.root, 'ComfyUI', 'input', 'studio-inputs', saved.name);
    fs.writeFileSync(input, Buffer.from([255, 216, 255, 217]));
    expect(() => again.studio.savedPicture(first.id)).toThrow(/changed on disk/);
    fs.unlinkSync(input);
    expect(() => again.studio.savedPicture(first.id)).toThrow(/missing/);
  }, 60_000);

  it('recognizes the tested H3 memory settings only when the selected profile has the complete preset', async () => {
    const s = sandbox();
    const m = await media(s, {});
    const inst = (await m.addInstalls({ folder: s.root })).added[0]!.install;
    const memory = ['dynamic-vram', 'fast-disk', 'disable-pinned-memory', 'disable-async-offload'];
    const input = { name: 'ComfyUI AMD', install: inst.id, port: await freePort(), memory, vramHeadroomGiB: 30 };
    const v = await m.createProfile({ ...input, vramHeadroomGiB: 26 });
    expect(m.studio.report().comfy.h3MemoryPreset).toBeUndefined();
    await m.updateProfile(v.profile.id, input);
    expect(m.studio.report().comfy.h3MemoryPreset).toBe(true);
    await m.updateProfile(v.profile.id, { ...input, memory: memory.slice(0, 3) });
    expect(m.studio.report().comfy.h3MemoryPreset).toBeUndefined();
  });

  it('a saved profile is the one started; one file missing refuses with its name; Check again asks once more; the older route is read through the loaders', async () => {
    const s = sandbox();
    const m = await media(s, { STANDIN_MODELS: JSON.stringify({ ...ALL_FILES, loras: [] }) });
    const inst = (await m.addInstalls({ folder: s.root })).added[0]!.install;
    const port = await freePort();
    const v = await m.createProfile({ name: 'ComfyUI AMD', install: inst.id, port, memory: [] });
    expect(m.studio.report().comfy).toEqual({ state: 'stopped', profile: 'ComfyUI AMD', port });
    const a = await m.studio.create({ recipe: H3.id, values: VALUES });
    expect(a).toMatchObject({ phase: 'starting', profileName: 'ComfyUI AMD' });
    const failed = await ended(m);
    expect(failed).toMatchObject({ state: 'failed', failure: 'ComfyUI does not have 1 of the files MiniMax H3 needs: minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors (the turbo LoRA, in loras). Nothing was sent.' });
    expect((await standinCalls(port)).prompts).toHaveLength(0);
    const r = m.studio.report();
    expect(r.recipes[0]).toMatchObject({ readiness: 'missing', missing: ['minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors'], note: expect.stringMatching(/^As ComfyUI listed its model files at /) });
    expect(r.results).toEqual([]);
    // known now: refused at once, before anything is started or sent
    await expect(m.studio.create({ recipe: H3.id, values: VALUES })).rejects.toThrow(/^ComfyUI does not have 1 of the files/);
    const asked = (await standinCalls(port)).models ?? 0;
    expect(asked).toBe(6); // one list for each folder the shipped recipes use (the add-ons' own folder is read on disk)
    await m.studio.check();
    expect((await standinCalls(port)).models).toBe(12);
    expect(m.report().profiles.map((x) => x.profile.id)).toEqual([v.profile.id]);
    // an older ComfyUI without /models/<folder>: its loaders' lists say the same
    await m.stop(v.profile.id);
    const s2 = sandbox();
    const old = await media(s2, { STANDIN_MODELS_VIA: 'object_info' });
    await old.addInstalls({ folder: s2.root });
    await old.studio.create({ recipe: H3.id, values: VALUES });
    expect(await ended(old)).toMatchObject({ state: 'done' });
    expect(old.studio.report().recipes[0]!.readiness).toBe('ready');
  }, 30_000);

  it('a failing run says why in plain words; Cancel while ComfyUI starts and while it runs; one at a time', async () => {
    const s = sandbox();
    const m = await media(s, { STANDIN_FAIL: 'MiniMaxH3ImageToVideo' });
    await m.addInstalls({ folder: s.root });
    await m.studio.create({ recipe: H3.id, values: VALUES });
    const failed = await ended(m);
    expect(failed).toMatchObject({ state: 'failed', failure: 'MiniMaxH3ImageToVideo (node 11) failed: torch.OutOfMemoryError: HIP out of memory. Tried to allocate 2.00 GiB' });
    expect(plainFailure(failed.failure).headline).toBe('The graphics card ran out of memory.');
    expect(m.studio.report().results).toEqual([]);
    // cancel while a slow ComfyUI starts: the attempt ends here, ComfyUI keeps starting
    const s2 = sandbox();
    const slow = await media(s2, { STANDIN_MODE: 'slow-1500', STANDIN_RUN_MS: '8000' });
    await slow.addInstalls({ folder: s2.root });
    const a = await slow.studio.create({ recipe: H3.id, values: VALUES });
    await expect(slow.studio.create({ recipe: H3.id, values: VALUES })).rejects.toThrow('Creative Studio is already getting MiniMax H3 ready. Wait for it, or cancel it.');
    const c = await slow.studio.cancel(a.id);
    expect(c).toMatchObject({ id: a.id, state: 'stopped', detail: expect.stringMatching(/^Cancelled while ComfyUI was starting\. ComfyUI keeps starting/) });
    const pid = slow.report().profiles[0]!.profile.id;
    await slow.settled(pid);
    await sleep(300);
    expect(slow.report().profiles[0]!.state).toBe('running');
    // cancel while it runs: ComfyUI is asked to interrupt it, as the Generate tab's Cancel does
    const b = await slow.studio.create({ recipe: H3.id, values: VALUES });
    const running = await until('the run in flight', () => { const x = slow.studio.report().current; return x?.state === 'running' ? x : undefined; });
    expect(running.id).toBe(b.id);
    await expect(slow.studio.create({ recipe: H3.id, values: VALUES })).rejects.toThrow('ComfyUI is already making MiniMax H3 · text to video. Wait for it to finish, or cancel it.');
    const stopped = await slow.studio.cancel(b.id);
    expect(stopped).toMatchObject({ state: 'stopped', detail: expect.stringMatching(/^Cancelled after \d+ s: Lattice Aspect asked ComfyUI to interrupt it\.$/) });
    const calls = await standinCalls(slow.report().profiles[0]!.profile.port);
    expect(calls.interrupts).toHaveLength(1);
  }, 30_000);

  it('the gallery: kept after ComfyUI stops and the app restarts while the file is there; a file gone says so; Remove keeps the file', async () => {
    const s = sandbox();
    const m = await media(s);
    await m.addInstalls({ folder: s.root });
    const a = await m.studio.create({ recipe: H3.id, values: VALUES });
    await ended(m);
    const b = await m.studio.create({ recipe: H3.id, values: { ...VALUES, prompt: 'Second.' } });
    await until('the second result', () => m.studio.report().results.length === 2);
    await m.stop(m.report().profiles[0]!.profile.id);
    // a new service on the same data: ComfyUI is not running, the results are listed from disk
    const again = await media(s);
    const r: StudioReport = again.studio.report();
    expect(r.comfy.state).toBe('stopped');
    expect(r.results.map((x) => [x.id, !!x.files[0]!.url])).toEqual([[b.id, true], [a.id, true]]);
    expect(r.current).toBeUndefined();
    const fileA = r.results[1]!.files[0]!.path!;
    fs.rmSync(fileA);
    const gone = again.studio.report().results.find((x) => x.id === a.id) as StudioItem;
    expect(gone.files[0]).toMatchObject({ path: fileA, missing: 'The file is not there now: it was moved or deleted.' });
    expect(gone.files[0]!.url).toBeUndefined();
    await expect(again.studio.file(a.id, '0')).rejects.toThrow(/^The file is not there now/);
    const fileB = r.results[0]!.files[0]!.path!;
    expect(again.studio.remove(b.id)).toEqual({ removed: b.id, kept: fileB });
    expect(fs.existsSync(fileB)).toBe(true);
    expect(again.studio.report().results.map((x) => x.id)).toEqual([a.id]);
    await expect(again.studio.file(b.id, '0')).rejects.toThrow('There is no Creative Studio result with that id.');
    const kept = JSON.parse(fs.readFileSync(path.join(s.data, 'local-media', 'runs.json'), 'utf8')) as { runs: Array<{ id: string; studio?: unknown }> };
    expect(kept.runs.map((x) => x.id)).toEqual([a.id]);
  }, 30_000);
});

describe('one start for both modes (the editor\'s card and the Studio\'s Create)', () => {
  it('a ComfyUI the editor\'s one press started is the one Create uses, and the press after a Create starts nothing new', async () => {
    const s = sandbox();
    const m = await media(s);
    await m.addInstalls({ folder: s.root });
    // the editor's card: one press makes the profile and starts it
    const pressed = await m.quickStart({});
    expect(pressed.created).toBe(true);
    const id = pressed.profile.profile.id;
    expect(m.studio.report().comfy).toMatchObject({ state: 'starting', profile: 'ComfyUI' });
    await m.settled(id);
    // Creative Studio's Create: the same ComfyUI, no second profile, no second process
    const made = await m.studio.create({ recipe: H3.id, values: VALUES });
    expect(made).toMatchObject({ phase: 'checking', profileName: 'ComfyUI' });
    expect(await ended(m)).toMatchObject({ state: 'done' });
    expect([m.report().profiles.length, children.length]).toEqual([1, 1]);
    // and the editor's press after it: the one running, nothing new
    expect(await m.quickStart({})).toMatchObject({ created: false, profile: { state: 'running', profile: { id } } });
    expect(children).toHaveLength(1);
  }, 30_000);

  it('Create starts ComfyUI through the one start: the profile it makes is the editor\'s, and the editor\'s press finds it running', async () => {
    const s = sandbox();
    const m = await media(s);
    await m.addInstalls({ folder: s.root });
    expect(m.studio.report().comfy).toEqual({ state: 'stopped', newProfile: true });
    await m.studio.create({ recipe: H3.id, values: VALUES });
    expect(await ended(m)).toMatchObject({ state: 'done' });
    const [p] = m.report().profiles;
    expect(p).toMatchObject({ state: 'running', profile: { name: 'ComfyUI', memory: ['dynamic-vram', 'fast-disk', 'disable-pinned-memory'], manager: true } });
    expect(p!.command!.args).toContain('--enable-manager');
    expect(await m.quickStart({})).toMatchObject({ created: false, profile: { profile: { id: p!.profile.id } } });
    expect(children).toHaveLength(1);
  }, 30_000);

  it('a restart ComfyUI asks for while Create starts it (ComfyUI-Manager after installing dependencies) is waited through', async () => {
    const s = sandbox();
    let spawned = 0;
    const spawn = (command: string, args: string[], options: SpawnOptions) => standinWith(spawned++ === 0 ? { STANDIN_MODE: 'reboot-at-start' } : {})(command, args, options);
    const m = await media(s, {}, { spawn });
    await m.addInstalls({ folder: s.root });
    const a = await m.studio.create({ recipe: H3.id, values: VALUES });
    expect(a).toMatchObject({ phase: 'starting' });
    expect(await ended(m)).toMatchObject({ id: a.id, state: 'done' });
    expect(spawned).toBe(2);
    expect(m.report().profiles[0]).toMatchObject({ state: 'running', restarts: 1 });
  }, 30_000);
});

describe('the Studio\'s routes', () => {
  it('every change needs the page key, the approval token and the Origin; a file is read from disk with a Range, behind the page key', async () => {
    const s = sandbox(), h = testApp();
    const m = await media(s, {}, { dataDir: h.config.dataDir });
    h.ctx.localMedia = m;
    const headers = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const report = await call(h.app, 'GET', '/api/local-media/studio');
    expect(report.status).toBe(200);
    expect(report.json).toMatchObject({ comfy: { state: 'none' }, results: [], limits: { keep: 200, runLimitMin: 120, pollSec: 1.5 } });
    expect((await call(h.app, 'GET', '/api/local-media/studio', undefined, NO_PAGE_KEY)).status).toBe(403);
    const posts: Array<[string, unknown]> = [['/api/local-media/studio/create', { recipe: H3.id, values: VALUES }], ['/api/local-media/studio/check', {}], ['/api/local-media/studio/results/a1b2c3d4/cancel', {}], ['/api/local-media/studio/results/a1b2c3d4/remove', {}]];
    for (const [url, body] of posts) {
      expect((await call(h.app, 'POST', url, body, { ...headers, ...NO_PAGE_KEY })).status, url).toBe(403);
      expect((await call(h.app, 'POST', url, body, { origin: 'http://127.0.0.1:4871' })).status, url).toBe(403);
      expect((await call(h.app, 'POST', url, body, { 'x-agentic-os-approval': h.ctx.orchestration.approvalToken })).status, url).toBe(403);
    }
    const none = await call(h.app, 'POST', '/api/local-media/studio/create', { recipe: H3.id, values: VALUES }, headers);
    expect([none.status, none.json.error]).toEqual([409, NO_COMFY_TEXT]);
    expect((await call(h.app, 'POST', '/api/local-media/studio/create', { recipe: H3.id, values: { ...VALUES, prompt: '' } }, headers)).json.error).toBe('Describe what you want first.');
    expect((await call(h.app, 'POST', '/api/local-media/studio/results/zzzz/cancel', {}, headers)).status).toBe(404);
    await m.addInstalls({ folder: s.root });
    const made = await call(h.app, 'POST', '/api/local-media/studio/create', { recipe: H3.id, values: VALUES }, headers);
    expect([made.status, made.json.phase]).toEqual([200, 'starting']);
    const done = await ended(m);
    const url = `http://127.0.0.1:4871${done.files[0]!.url!}`;
    const whole = await h.app.request(url, { headers: { cookie: pageCookieOf(h.ctx) } });
    const bytes = fs.readFileSync(done.files[0]!.path!);
    expect([whole.status, whole.headers.get('content-type'), whole.headers.get('content-security-policy'), whole.headers.get('accept-ranges')]).toEqual([200, 'video/mp4', "default-src 'none'; sandbox", 'bytes']);
    expect(Buffer.from(await whole.arrayBuffer()).equals(bytes)).toBe(true);
    const part = await h.app.request(url, { headers: { cookie: pageCookieOf(h.ctx), range: 'bytes=4-9' } });
    expect([part.status, part.headers.get('content-range'), part.headers.get('content-length')]).toEqual([206, `bytes 4-9/${bytes.length}`, '6']);
    expect(Buffer.from(await part.arrayBuffer()).equals(bytes.subarray(4, 10))).toBe(true);
    expect((await h.app.request(url, { headers: { cookie: '' } })).status).toBe(403);
    expect((await h.app.request(`http://127.0.0.1:4871/api/local-media/studio/results/${done.id}/file?i=1`, { headers: { cookie: pageCookieOf(h.ctx) } })).status).toBe(404);
    expect((await h.app.request(`http://127.0.0.1:4871/api/local-media/studio/results/${done.id}/file?i=../x`, { headers: { cookie: pageCookieOf(h.ctx) } })).status).toBe(404);
    const removed = await call(h.app, 'POST', `/api/local-media/studio/results/${done.id}/remove`, {}, headers);
    expect(removed.json).toEqual({ removed: done.id, kept: done.files[0]!.path });
    expect(fs.existsSync(done.files[0]!.path!)).toBe(true);
  }, 30_000);
});
