import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, call, NO_PAGE_KEY, pageCookieOf } from './helpers.js';
import { LocalMedia } from '../local-media/service.js';
import { discoverSettings, type ApiGraph } from '../../shared/local-media-generate.js';
import { RECIPES, cardFirst, matchFiles, recipeGraph, recipeProblems, resolveRecipeForCard, studioValues, viaKey } from '../../shared/local-media-recipes.js';
import { finishedWell, noEditorRunText, oursLeftOutText, ownRecipe, ownRecipeId, readEditorHistory, runName, savedWords, workflowMakes } from '../../shared/local-media-own.js';
import type { StudioItem } from '../../shared/local-media-studio.js';

/**
 * Workflows move from the Advanced Workflow Editor into Creative Studio (2026-11-23). Every ComfyUI here is the stand-in Node
 * script (fixtures/fake-comfyui.cjs) run in place of python.exe on a free port; a test "runs a workflow in the editor" by
 * POSTing /prompt to it as ComfyUI's own page does, extra_data and all, so its /history holds what ComfyUI 0.42.1's would. It
 * runs nothing, writes a small picture or a few bytes named .mp4 where ComfyUI would, and ends itself within 20 s; each test
 * ends what it started. No real ComfyUI, model or GPU is used and nothing under the owner's folders is touched.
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

function sandbox() {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'lmf-'));
  dirs.push(dir);
  const root = path.join(dir, 'ComfyUI_windows_portable');
  write(path.join(root, 'python_embeded', 'python.exe'), 'not a real python');
  write(path.join(root, 'ComfyUI', 'main.py'), '# stand-in main.py\n');
  fs.mkdirSync(path.join(root, 'ComfyUI', 'comfy'), { recursive: true });
  write(path.join(root, 'ComfyUI', 'comfyui_version.py'), '__version__ = "0.42.1"\n');
  return { dir, data: path.join(dir, 'data'), root };
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
}

const MODELS = { checkpoints: ['stand-in.safetensors'], diffusion_models: [], text_encoders: [], vae: [], loras: [] };
const standin = (env: Record<string, string> = {}) => (command: string, args: string[], options: SpawnOptions) => {
  const c = nodeSpawn(process.execPath, [COMFY, ...args], { ...options, env: { ...options.env, STANDIN_MODE: 'ok', STANDIN_LIFE_MS: '20000', STANDIN_MODELS: JSON.stringify(MODELS), ...env } });
  children.push(c);
  return c;
};

/** A running stand-in ComfyUI with a profile, as the editor shows it. */
async function running(s: ReturnType<typeof sandbox>, more: Partial<ConstructorParameters<typeof LocalMedia>[0]> = {}) {
  const m = new LocalMedia({ dataDir: s.data, spawn: standin(), pollMs: 100, graceMs: 500, guardEveryMs: 60_000, followEveryMs: 50, commandLineOf: async () => null, quickPorts: [await freePort()], ...more });
  services.push(m);
  const inst = (await m.addInstalls({ folder: s.root })).added[0]!.install;
  const port = await freePort();
  const v = await m.createProfile({ name: 'ComfyUI', install: inst.id, port, memory: [] });
  await m.start(v.profile.id);
  await m.settled(v.profile.id);
  expect(m.get(v.profile.id).state).toBe('running');
  return { m, profile: v.profile.id, port };
}

async function until<T>(what: string, fn: () => T | undefined | false | Promise<T | undefined | false>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(40);
  }
}

/** A run of a workflow "in the editor": ComfyUI's page POSTs /prompt with its own graph in extra_pnginfo (no name). */
async function runInEditor(port: number, graph: ApiGraph, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await fetch(`http://127.0.0.1:${port}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_id: 'page', prompt: graph, extra_data: { extra_pnginfo: { workflow: { id: '4125c6df-9bca-430d-8e85-7cff9cc592d4', nodes: [], links: [] } }, auth_token_comfy_org: 'never-kept', ...extra } }) });
  const a = await r.json() as { prompt_id: string };
  await until('the run to end', async () => {
    const h = await (await fetch(`http://127.0.0.1:${port}/history/${a.prompt_id}`)).json() as Record<string, unknown>;
    return a.prompt_id in h;
  });
  return a.prompt_id;
}
const standinCalls = async (port: number) => (await fetch(`http://127.0.0.1:${port}/standin/calls`)).json() as Promise<{ prompts: Array<{ prompt: ApiGraph }>; histories?: string[] }>;

/** A small text-to-image workflow in API form, as ComfyUI's page sends it (each node with its _meta.title). */
const PICTURE: ApiGraph = {
  '3': { class_type: 'KSampler', inputs: { seed: 42, steps: 20, cfg: 8, sampler_name: 'euler', scheduler: 'normal', denoise: 1, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] }, _meta: { title: 'KSampler' } },
  '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'stand-in.safetensors' }, _meta: { title: 'Load Checkpoint' } },
  '5': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 384, batch_size: 1 }, _meta: { title: 'Empty Latent Image' } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: 'a lighthouse at dusk, oil painting', clip: ['4', 1] }, _meta: { title: 'Positive prompt' } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['4', 1] }, _meta: { title: 'Negative prompt' } },
  '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] }, _meta: { title: 'VAE Decode' } },
  '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'Fox_Portrait', images: ['8', 0] }, _meta: { title: 'Save Image' } },
  '10': { class_type: 'ImageSharpen', inputs: { enabled: true, sharpen_radius: 1, image: ['8', 0] }, _meta: { title: 'Sharpen' } },
};
/** A video workflow: a float node's "value" titled as a length, saved by SaveVideo. */
const VIDEO: ApiGraph = {
  '1': { class_type: 'UNETLoader', inputs: { unet_name: 'video_model.safetensors', weight_dtype: 'default' }, _meta: { title: 'Load Diffusion Model' } },
  '2': { class_type: 'CLIPTextEncode', inputs: { text: 'waves on a basalt shore', clip: ['1', 0] }, _meta: { title: 'Prompt' } },
  '3': { class_type: 'PrimitiveFloat', inputs: { value: 5 }, _meta: { title: 'Length (seconds)' } },
  '4': { class_type: 'RandomNoise', inputs: { noise_seed: 7 }, _meta: { title: 'Noise' } },
  '5': { class_type: 'SaveVideo', inputs: { filename_prefix: 'video/Shore', format: 'auto', codec: 'auto', video: ['2', 0] }, _meta: { title: 'Save Video' } },
};

describe('ComfyUI\'s history, read: the newest good run first, its kind and the name Add starts with', () => {
  const entry = (graph: ApiGraph, at: number, more: { status?: string; messages?: unknown[]; outputs?: unknown; extra?: unknown } = {}) => ({
    prompt: [1, 'x', graph, more.extra ?? { create_time: at - 1000 }, ['9']],
    outputs: more.outputs ?? {},
    status: { status_str: more.status ?? 'success', completed: (more.status ?? 'success') === 'success', messages: more.messages ?? [['execution_start', { timestamp: at - 900 }], ['execution_success', { timestamp: at }]] },
    meta: {},
  });
  const ids = ['a1111111-1111-4111-8111-111111111111', 'b2222222-2222-4222-8222-222222222222', 'c3333333-3333-4333-8333-333333333333', 'd4444444-4444-4444-8444-444444444444', 'e5555555-5555-4555-8555-555555555555'];
  const listing = {
    [ids[0]!]: entry(PICTURE, 1000, { outputs: { 9: { images: [{ filename: 'Fox_Portrait_00001_.png', subfolder: '', type: 'output' }] } } }),
    [ids[1]!]: entry(VIDEO, 2000, { outputs: { 5: { images: [{ filename: 'Shore_00001.mp4', subfolder: 'video', type: 'output' }], animated: [true] } }, extra: { create_time: 1500, workflow_metadata: { workflow_id: 'x', title: 'Basalt shore' } } }),
    [ids[2]!]: entry(PICTURE, 3000, { status: 'error', messages: [['execution_error', { node_id: '3', node_type: 'KSampler', exception_message: 'HIP out of memory', timestamp: 3000 }]] }),
    [ids[3]!]: entry({ x: { class_type: 'LoadImage', inputs: { image: 'a.png' } } }, 500),
    [ids[4]!]: entry(PICTURE, 2500, { status: 'error', messages: [['execution_interrupted', { timestamp: 2500 }]] }),
  };

  it('offers the runs that finished well, newest first by ComfyUI\'s own timestamps; counts the failed and the interrupted; never throws', () => {
    const r = readEditorHistory(listing, { taken: ['Fox Portrait'] });
    expect(r.failed).toBe(2);
    expect(r.runs.map((x) => [x.promptId, x.makes, x.name, x.at])).toEqual([[ids[1], 'video', 'Basalt shore', 2000], [ids[0], 'image', 'Fox Portrait 2', 1000], [ids[3], undefined, 'My picture workflow', 500]]);
    expect(r.runs[0]!.title).toBe('Basalt shore');
    expect(r.runs[0]!.files).toEqual([{ filename: 'Shore_00001.mp4', subfolder: 'video', type: 'output', node: '5', kind: 'video' }]);
    expect(r.runs[0]!.graph).toEqual(VIDEO);
    expect(r.runs[2]!.problem).toMatch(/^It saves no picture or video/);
    expect(readEditorHistory(listing, { offered: 1 }).runs.map((x) => x.promptId)).toEqual([ids[1]]);
    for (const junk of [undefined, null, 42, 'x', [], { 'not-a-uuid!': {} }, { [ids[0]!]: { prompt: 'x', status: { status_str: 'success' } } }]) expect(() => readEditorHistory(junk)).not.toThrow();
    // a graph ComfyUI ran that the store does not take is offered with the store's own sentence, not added
    const big = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [String(i), { class_type: 'X', inputs: {} }]));
    expect(readEditorHistory({ [ids[0]!]: entry(big as ApiGraph, 1) }).runs[0]!.problem).toBe('The workflow has 501 nodes; at most 500 are taken.');
    expect([finishedWell(listing[ids[0]!]), finishedWell(listing[ids[2]!]), finishedWell(listing[ids[4]!]), finishedWell({})]).toEqual([true, false, false, false]);
  });

  it('leaves out the runs the app sent itself (counted, not offered and not counted as failed), so the newest run from the editor comes first', () => {
    // the video (newest good) and the interrupted run were Creative Studio's: the picture from the editor is "just ran"
    const r = readEditorHistory(listing, { ours: (id) => id === ids[1] || id === ids[4] });
    expect([r.ours, r.failed, r.runs.map((x) => x.promptId)]).toEqual([2, 1, [ids[0], ids[3]]]);
    expect(readEditorHistory(listing).ours).toBe(0);
    // only the app's own runs: nothing is offered in their place
    expect(readEditorHistory({ [ids[1]!]: listing[ids[1]!] }, { ours: () => true })).toEqual({ runs: [], failed: 0, ours: 1 });
    expect(noEditorRunText(1)).toBe('Nothing has run from the editor in this ComfyUI yet: its one recent run came from Creative Studio or Your own workflows, which have it already. Run the workflow once in the editor, then press Look again.');
    expect(oursLeftOutText(3)).toBe('3 runs from Creative Studio or Your own workflows are left out: only runs from the editor are offered.');
  });

  it('a picture or a video by its save node (a video wins), then by the files; the name from the title, the save prefix, or a plain one, numbered when taken', () => {
    expect([workflowMakes(PICTURE), workflowMakes(VIDEO), workflowMakes({ ...PICTURE, v: { class_type: 'VHS_VideoCombine', inputs: { filename_prefix: 'x' } } })]).toEqual(['image', 'video', 'video']);
    expect(workflowMakes({ a: { class_type: 'MyCustomSaver', inputs: {} } }, [{ filename: 'a.webm', subfolder: '', type: 'output', node: 'a', kind: 'video' }])).toBe('video');
    expect(workflowMakes({ a: { class_type: 'ImageSharpen', inputs: {} } })).toBeUndefined();
    expect(runName(PICTURE)).toBe('Fox Portrait');
    expect(runName(VIDEO, { makes: 'video' })).toBe('Shore');
    expect(runName(PICTURE, { title: 'My lighthouse' })).toBe('My lighthouse');
    expect(runName({ s: { class_type: 'SaveImage', inputs: { filename_prefix: 'ComfyUI' } } }, { makes: 'image' })).toBe('My picture workflow');
    expect(runName(PICTURE, { taken: ['fox portrait', 'Fox Portrait 2'] })).toBe('Fox Portrait 3');
    const file = (filename: string, kind: 'image' | 'video') => ({ filename, subfolder: '', type: 'output', node: '9', kind });
    expect([savedWords([]), savedWords([file('a.png', 'image')]), savedWords([file('a.mp4', 'video'), file('a.png', 'image'), file('b.png', 'image')])]).toEqual(['no file', 'a picture', 'a video and 2 pictures']);
  });
});

describe('an own workflow as a Creative Studio model', () => {
  const recipeOf = (graph: ApiGraph, exposed?: Array<{ node: string; input: string; label?: string }>) => ownRecipe({ id: 'a1b2c3d4', name: 'Fox portrait', addedAt: '2026-11-23T10:00:00.000Z', graph, exposed: exposed ?? discoverSettings(graph).settings.filter((s) => s.exposed).map((s) => ({ node: s.node, input: s.input })) })!;

  it('its controls from the starting ticks: the description, the seed, the size and steps as numbers, the rest under More settings', () => {
    const r = recipeOf(PICTURE);
    expect([r.id, r.kind, r.model, r.summary, r.own]).toEqual(['own-a1b2c3d4', 'image', 'Fox portrait', 'A picture from your ComfyUI workflow.', { workflow: 'a1b2c3d4', nodes: 8, addedAt: '2026-11-23T10:00:00.000Z' }]);
    expect(r.controls.map((c) => `${c.id}:${c.kind}:${c.label}${'more' in c && c.more ? ':more' : ''}`)).toEqual([
      '3:seed:seed:Seed', '3:steps:number:Steps', '5:width:number:Width', '5:height:number:Height', '6:text:prompt:Description', '7:text:text:Negative prompt:more', '9:filename_prefix:text:File name start:more',
    ]);
    expect(r.controls.find((c) => c.kind === 'prompt')).toMatchObject({ default: 'a lighthouse at dusk, oil painting', at: { node: '6', input: 'text' } });
    expect(recipeProblems(r)).toEqual([]);
    // what the owner ticks and labels: cfg and a switch join More settings, the owner's label wins
    const ticked = recipeOf(PICTURE, [{ node: '6', input: 'text', label: 'Scene' }, { node: '3', input: 'cfg' }, { node: '10', input: 'enabled' }]);
    expect(ticked.controls.map((c) => `${c.id}:${c.kind}:${c.label}${'more' in c && c.more ? ':more' : ''}`)).toEqual(['3:cfg:number:KSampler · cfg:more', '6:text:prompt:Scene', '10:enabled:toggle:Sharpen · enabled:more']);
    // a video's length is recognised (a float node titled as one) and ticked to start with
    const v = recipeOf(VIDEO);
    expect(v.kind).toBe('video');
    expect(v.controls.map((c) => `${c.id}:${c.kind}:${c.label}`)).toEqual(['2:text:prompt:Description', '3:value:number:Length', '4:noise_seed:seed:Seed', '5:filename_prefix:text:File name start']);
    expect(v.controls.find((c) => c.id === '3:value')).toMatchObject({ number: 'float', default: 5 });
    // a workflow that saves neither a picture nor a video is not a Studio model
    expect(ownRecipe({ id: 'a1b2c3d4', name: 'x', addedAt: '', graph: { a: { class_type: 'LoadImage', inputs: { image: 'a.png' } } }, exposed: [] })).toBeUndefined();
  });

  it('its model files are checked against what its own loaders list; a value is set in its own type and nothing else changes', () => {
    const r = recipeOf(PICTURE);
    expect(r.files).toEqual([{ name: 'stand-in.safetensors', folder: 'checkpoints', role: 'the checkpoint', at: [{ node: '4', input: 'ckpt_name' }], via: { classType: 'CheckpointLoaderSimple', input: 'ckpt_name' } }]);
    const key = viaKey({ classType: 'CheckpointLoaderSimple', input: 'ckpt_name' });
    expect(matchFiles(r, { [key]: ['stand-in.safetensors'] }).readiness).toBe('ready');
    expect(matchFiles(r, { [key]: ['other.safetensors'] })).toMatchObject({ readiness: 'missing', missing: [{ name: 'stand-in.safetensors' }] });
    expect(matchFiles(r, { checkpoints: ['stand-in.safetensors'] }).readiness).toBe('unknown');
    const checked = studioValues(r, { '6:text': ' a red fox ', '3:seed': 9, '3:steps': 12 });
    expect(checked).toMatchObject({ values: { '6:text': 'a red fox', '3:seed': 9, '3:steps': 12, '5:width': 512, '7:text': 'blurry' } });
    expect(studioValues(r, { '3:steps': 12.5 })).toEqual({ problem: 'Steps must be a whole number.' });
    expect(studioValues(r, { '6:text': '' })).toEqual({ problem: 'Describe what you want first.' });
    // left out, the description is the workflow's own (an agent may send only what it changes)
    expect(studioValues(r, {})).toMatchObject({ values: { '6:text': 'a lighthouse at dusk, oil painting' } });
    const { graph } = recipeGraph(r, (checked as { values: Record<string, string | number> }).values);
    expect(graph['6']!.inputs).toEqual({ text: 'a red fox', clip: ['4', 1] });
    expect(graph['3']!.inputs).toEqual({ ...PICTURE['3']!.inputs, seed: 9, steps: 12 });
    expect(graph['4']).toEqual(PICTURE['4']);
  });
});

describe('Add to Creative Studio against the stand-in ComfyUI', () => {
  it('lists the runs ComfyUI kept (newest good first, the failed counted, what each saved with its picture); Add makes the same entry a paste makes', async () => {
    const s = sandbox();
    const { m, profile, port } = await running(s);
    expect((await m.fromEditor.list(profile)).runs).toEqual([]);
    const picture = await runInEditor(port, PICTURE);
    await runInEditor(port, { ...PICTURE, '3': { ...PICTURE['3']!, class_type: 'StandinFail' } });
    const video = await runInEditor(port, VIDEO, { workflow_metadata: { title: 'Basalt shore' } });
    const listed = await m.fromEditor.list(profile);
    expect((await standinCalls(port)).histories).toEqual(['20', '20']);
    expect([listed.profileName, listed.failed, listed.ours, listed.queued, listed.limits]).toEqual(['ComfyUI', 1, 0, 0, { read: 20, offered: 5 }]);
    expect(listed.runs.map((r) => [r.promptId, r.makes, r.name, r.nodes])).toEqual([[video, 'video', 'Basalt shore', 5], [picture, 'image', 'Fox Portrait', 8]]);
    expect(listed.runs[1]!.thumb).toEqual({ url: `/api/local-media/editor/runs/${picture}/view?profile=${profile}&i=0`, kind: 'image' });
    expect(JSON.stringify(listed)).not.toContain('never-kept');
    // Add: the graph read from ComfyUI's history again, kept as one of the owner's own workflows
    const added = await m.fromEditor.add({ profile, promptId: picture, name: 'Fox portrait' });
    expect(added).toMatchObject({ name: 'Fox portrait', makes: 'image', recipe: ownRecipeId(added.workflow) });
    const pasted = m.generate.addWorkflow({ name: 'Pasted', workflow: JSON.stringify(PICTURE) });
    const stored = (id: string) => { const v = JSON.parse(fs.readFileSync(path.join(s.data, 'local-media', 'workflows', `${id}.json`), 'utf8')) as Record<string, unknown>; delete v.id; delete v.name; delete v.addedAt; return v; };
    expect(stored(added.workflow)).toEqual(stored(pasted.id));
    expect(stored(added.workflow).graph).toEqual(PICTURE);
    // refusals in one sentence: a run that failed, one ComfyUI no longer has, a name taken
    const failed = (await (await fetch(`http://127.0.0.1:${port}/history?max_items=8`)).json() as Record<string, { status: { status_str: string } }>);
    const failedId = Object.entries(failed).find(([, e]) => e.status.status_str === 'error')![0];
    await expect(m.fromEditor.add({ profile, promptId: failedId, name: 'x' })).rejects.toThrow(/did not finish without an error/);
    await expect(m.fromEditor.add({ profile, promptId: '00000000-0000-4000-8000-000000000000', name: 'x' })).rejects.toThrow(/no longer has that run/);
    await expect(m.fromEditor.add({ profile, promptId: video, name: 'fox PORTRAIT' })).rejects.toThrow('A workflow named Fox portrait is already added. Choose another name.');
    // the next listing starts the name past the ones taken
    expect((await m.fromEditor.list(profile)).runs.find((r) => r.promptId === picture)!.name).toBe('Fox Portrait 2');
    m.generate.addWorkflow({ name: 'Fox Portrait 2', workflow: JSON.stringify(PICTURE) });
    expect((await m.fromEditor.list(profile)).runs.find((r) => r.promptId === picture)!.name).toBe('Fox Portrait 3');
    // a run still going is counted, so the editor can say so
    const slowGraph = { ...PICTURE, '99': { class_type: 'StandinDelay', inputs: { standin_ms: 4000 } } };
    await fetch(`http://127.0.0.1:${port}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: slowGraph }) });
    expect((await m.fromEditor.list(profile)).queued).toBe(1);
  }, 40_000);

  it('the Studio lists it under its kind with its controls and readiness; Create sends it as a recipe; Remove forgets the entry and keeps the file', async () => {
    const s = sandbox();
    const { m, profile, port } = await running(s);
    const picture = await runInEditor(port, PICTURE);
    const added = await m.fromEditor.add({ profile, promptId: picture, name: 'Fox portrait' });
    const gone = m.generate.addWorkflow({ name: 'Gone file', workflow: JSON.stringify({ ...PICTURE, '4': { ...PICTURE['4']!, inputs: { ckpt_name: 'gone.safetensors' } } }) });
    const custom = m.generate.addWorkflow({ name: 'Custom loader', workflow: JSON.stringify({ ...PICTURE, '4': { class_type: 'MyGGUFLoader', inputs: { unet_name: 'x.gguf' } } }) });
    m.generate.addWorkflow({ name: 'No picture', workflow: JSON.stringify({ a: { class_type: 'LoadImage', inputs: { image: 'a.png' } } }) });
    // the models the Studio lists (and an agent reads): the shipped recipes, then the own ones that save a picture or a video
    expect(m.studio.recipes().map((r) => r.id)).toEqual([...cardFirst(RECIPES.map((r) => resolveRecipeForCard(r, m.studio.report().card))).map((r) => r.id), added.recipe, ownRecipeId(gone.id), ownRecipeId(custom.id)]);
    const view = (id: string) => until(`${id} checked`, () => { const v = m.studio.report().recipes.find((r) => r.recipe.id === id); return v && v.readiness !== 'checking' && v.readiness !== 'unknown' ? v : undefined; });
    expect(await view(added.recipe)).toMatchObject({ readiness: 'ready', missing: [], recipe: { kind: 'image', own: { workflow: added.workflow, nodes: 8 } } });
    expect(await view(ownRecipeId(gone.id))).toMatchObject({ readiness: 'missing', missing: ['gone.safetensors'] });
    const unknown = m.studio.report().recipes.find((r) => r.recipe.id === ownRecipeId(custom.id))!;
    expect(unknown.readiness).toBe('unknown');
    expect(unknown.note).toContain('ComfyUI does not have the MyGGUFLoader node now');
    // Create, as a recipe: the values set, the rest of the graph as ComfyUI ran it, the result in the gallery
    await expect(m.studio.create({ recipe: ownRecipeId(gone.id), values: {} })).rejects.toThrow('ComfyUI does not have any of the files Gone file needs: gone.safetensors (the checkpoint, in checkpoints). Nothing was sent.');
    await m.studio.create({ recipe: added.recipe, values: { '6:text': 'a red fox in snow', '3:seed': 77, '3:steps': 8 } });
    const done = await until('the Create to end', () => { const c = m.studio.report().current; return c && !['preparing', 'running'].includes(c.state) ? c : undefined; }) as StudioItem;
    expect([done.state, done.recipe, done.recipeName, done.kind, done.prompt]).toEqual(['done', added.recipe, 'Fox portrait', 'image', 'a red fox in snow']);
    const sent = (await standinCalls(port)).prompts.at(-1)!.prompt;
    expect(sent['6']!.inputs).toEqual({ text: 'a red fox in snow', clip: ['4', 1] });
    expect(sent['3']!.inputs).toEqual({ ...PICTURE['3']!.inputs, seed: 77, steps: 8 });
    expect(sent['9']).toEqual(PICTURE['9']);
    const result = m.studio.report().results[0]!;
    expect([result.id, result.files[0]!.kind, fs.existsSync(result.files[0]!.path!)]).toEqual([done.id, 'image', true]);
    // Remove: the entry goes from the store and the Studio; the result and its file stay
    m.generate.removeWorkflow(added.workflow);
    expect(m.studio.recipes().map((r) => r.id)).not.toContain(added.recipe);
    expect(fs.existsSync(path.join(s.data, 'local-media', 'workflows', `${added.workflow}.json`))).toBe(false);
    expect(m.studio.report().results.map((r) => r.id)).toEqual([done.id]);
    expect(fs.existsSync(result.files[0]!.path!)).toBe(true);
    await expect(m.studio.create({ recipe: added.recipe, values: {} })).rejects.toThrow('Choose a model.');
  }, 40_000);

  it('after a Creative Studio picture, "the workflow you just ran" is still the run from the editor; with only Studio runs, none is offered', async () => {
    const s = sandbox();
    const { m, profile, port } = await running(s);
    // a workflow the Studio knows (an own one), then Create: ComfyUI's history now holds a Studio run and nothing from the editor
    const own = m.generate.addWorkflow({ name: 'Lighthouse', workflow: JSON.stringify(PICTURE) });
    const createOnce = async (text: string) => {
      await m.studio.create({ recipe: ownRecipeId(own.id), values: { '6:text': text } });
      return await until('the Create to end', () => { const c = m.studio.report().current; return c && !['preparing', 'running'].includes(c.state) ? c : undefined; }) as StudioItem;
    };
    expect((await createOnce('a lighthouse in fog')).state).toBe('done');
    const onlyStudio = await m.fromEditor.list(profile);
    expect([onlyStudio.runs, onlyStudio.ours, onlyStudio.failed]).toEqual([[], 1, 0]);
    // a run in the editor, then another Studio picture: the editor's run is the default, the Studio's left out and counted
    const editor = await runInEditor(port, VIDEO);
    await sleep(20);
    expect((await createOnce('a lighthouse at noon')).state).toBe('done');
    const listed = await m.fromEditor.list(profile);
    expect([listed.runs.map((r) => r.promptId), listed.ours]).toEqual([[editor], 2]);
    // the Studio's runs are still in ComfyUI's history (newer than the editor's): they are left out by id, not by age
    const history = await (await fetch(`http://127.0.0.1:${port}/history?max_items=20`)).json() as Record<string, unknown>;
    expect(Object.keys(history)).toHaveLength(3);
  }, 40_000);
});

describe('the routes', () => {
  it('reads behind the page key; Add needs the page key, the approval token and the Origin; a run\'s picture only as its history names it', async () => {
    const s = sandbox(), h = testApp();
    const { m, profile, port } = await running(s, { dataDir: h.config.dataDir });
    h.ctx.localMedia = m;
    const headers = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const runs = `/api/local-media/editor/runs?profile=${profile}`;
    expect((await call(h.app, 'GET', runs, undefined, NO_PAGE_KEY)).status).toBe(403);
    expect((await call(h.app, 'GET', runs)).json).toMatchObject({ profile, runs: [], failed: 0 });
    expect((await call(h.app, 'GET', '/api/local-media/editor/runs?profile=../x')).status).toBe(400);
    expect((await call(h.app, 'GET', '/api/local-media/editor/runs?profile=a1b2c3d4')).status).toBe(404);
    const picture = await runInEditor(port, PICTURE);
    const listed = (await call(h.app, 'GET', runs)).json as { runs: Array<{ promptId: string; thumb: { url: string } }> };
    expect(listed.runs.map((r) => r.promptId)).toEqual([picture]);
    const thumb = await h.app.request(`http://127.0.0.1:4871${listed.runs[0]!.thumb.url}`, { headers: { cookie: pageCookieOf(h.ctx) } });
    expect([thumb.status, thumb.headers.get('content-type'), thumb.headers.get('content-security-policy')]).toEqual([200, 'image/png', "default-src 'none'; sandbox"]);
    expect((await h.app.request(`http://127.0.0.1:4871${listed.runs[0]!.thumb.url}`, { headers: { cookie: '' } })).status).toBe(403);
    expect((await h.app.request(`http://127.0.0.1:4871/api/local-media/editor/runs/${picture}/view?profile=${profile}&i=3`, { headers: { cookie: pageCookieOf(h.ctx) } })).status).toBe(404);
    expect((await h.app.request(`http://127.0.0.1:4871/api/local-media/editor/runs/not-an-id!/view?profile=${profile}&i=0`, { headers: { cookie: pageCookieOf(h.ctx) } })).status).toBe(404);
    const body = { profile, promptId: picture, name: 'Fox portrait' };
    expect((await call(h.app, 'POST', '/api/local-media/editor/add', body, { ...headers, ...NO_PAGE_KEY })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/local-media/editor/add', body, { origin: 'http://127.0.0.1:4871' })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/local-media/editor/add', body, { 'x-agentic-os-approval': h.ctx.orchestration.approvalToken })).status).toBe(403);
    const ok = await call(h.app, 'POST', '/api/local-media/editor/add', body, headers);
    expect([ok.status, ok.json.name, ok.json.makes]).toEqual([200, 'Fox portrait', 'image']);
    expect((await call(h.app, 'GET', '/api/local-media/studio')).json.recipes.map((r: { recipe: { id: string } }) => r.recipe.id)).toContain(ok.json.recipe);
    // a ComfyUI that is not running is refused with Start's own sentence
    await m.stop(profile);
    const stopped = await call(h.app, 'GET', runs);
    expect([stopped.status, stopped.json.error]).toEqual([409, 'ComfyUI is not running. Start it on the Servers tab first.']);
  }, 40_000);
});
