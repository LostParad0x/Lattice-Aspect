import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, call, NO_PAGE_KEY, pageCookieOf } from './helpers.js';
import { LocalMedia } from '../local-media/service.js';
import { withPath } from '../local-media/generate.js';
import {
  applySettings, discoverSettings, executionErrorText, historyFiles, historyOutcome, parseWorkflowText, promptErrorText, settingKind, workflowProblemOrGraph,
  type ApiGraph, type MediaRunRecord,
} from '../../shared/local-media-generate.js';

/**
 * Image and video, the Generate tab (cockpit plan M3, 2026-11-22). Every ComfyUI here is the stand-in Node script
 * (fixtures/fake-comfyui.cjs) run in place of python.exe on a free port: it answers /prompt, /history, /view, /interrupt and
 * /queue in ComfyUI's shapes, runs nothing, and ends itself within 20 s; each test ends what it started by its handle. No
 * real ComfyUI or Python is run and nothing under the owner's folders is touched.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const COMFY = path.join(here, 'fixtures', 'fake-comfyui.cjs');
const GIB = 1024 ** 3;
const children: ChildProcess[] = [];
const dirs: string[] = [];
const services: LocalMedia[] = [];

afterEach(async () => {
  for (const s of services.splice(0)) await s.shutdown().catch(() => undefined);
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) { try { c.kill(); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a log still open: left for the OS */ } }
});

const write = (file: string, text = '') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

/** A fake portable build and a data folder under the temp folder. */
function sandbox() {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'lmg-'));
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

function standin(command: string, args: string[], options: SpawnOptions) {
  const c = nodeSpawn(process.execPath, [COMFY, ...args], { ...options, env: { ...options.env, STANDIN_MODE: 'ok', STANDIN_LIFE_MS: '20000' } });
  children.push(c);
  return c;
}

function media(s: ReturnType<typeof sandbox>, more: Partial<ConstructorParameters<typeof LocalMedia>[0]> = {}): LocalMedia {
  const m = new LocalMedia({ dataDir: s.data, spawn: standin, pollMs: 100, graceMs: 500, guardEveryMs: 60_000, followEveryMs: 50, commandLineOf: async () => null, ...more });
  services.push(m);
  return m;
}

/** A running stand-in ComfyUI with a profile, and the workflow added. */
async function running(s: ReturnType<typeof sandbox>, more: Partial<ConstructorParameters<typeof LocalMedia>[0]> = {}, graph: ApiGraph = GRAPH, stopOnLowCommit = false) {
  const m = media(s, more);
  const inst = (await m.addInstalls({ folder: s.root })).added[0]!.install;
  const port = await freePort();
  const v = await m.createProfile({ name: 'ComfyUI AMD', install: inst.id, port, memory: [], stopOnLowCommit });
  await m.start(v.profile.id);
  await m.settled(v.profile.id);
  expect(m.get(v.profile.id).state).toBe('running');
  const w = m.generate.addWorkflow({ name: 'Picture', workflow: JSON.stringify(graph) });
  return { m, profile: v.profile.id, port, inst, w };
}
const standinCalls = async (port: number) => (await fetch(`http://127.0.0.1:${port}/standin/calls`)).json() as Promise<{ prompts: Array<{ prompt: ApiGraph }>; interrupts: unknown[]; queue: unknown[]; views: string[] }>;

/** A small text-to-image workflow in API format, as ComfyUI's Workflow › Export (API) writes it. */
const GRAPH: ApiGraph = {
  '3': { class_type: 'KSampler', inputs: { seed: 42, steps: 20, cfg: 8, sampler_name: 'euler', scheduler: 'normal', denoise: 1, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] }, _meta: { title: 'KSampler' } },
  '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'stand-in.safetensors' }, _meta: { title: 'Load Checkpoint' } },
  '5': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 384, batch_size: 1 }, _meta: { title: 'Empty Latent Image' } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: 'a lighthouse at dusk, oil painting', clip: ['4', 1] }, _meta: { title: 'Positive prompt' } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['4', 1] }, _meta: { title: 'Negative prompt' } },
  '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
  '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'lattice/test', images: ['8', 0] } },
  '10': { class_type: 'ImageSharpen', inputs: { enabled: true, sharpen_radius: 1, image: ['8', 0] } },
};
const slow = (ms: number): ApiGraph => ({ ...GRAPH, '99': { class_type: 'StandinDelay', inputs: { standin_ms: ms } } });

describe('a workflow: strict validation, its settings found in the graph', () => {
  it('takes the API format and refuses everything else with one sentence, never throwing', () => {
    expect(parseWorkflowText(JSON.stringify(GRAPH))).toMatchObject({ nodes: 8 });
    const refused = (v: unknown) => { const r = parseWorkflowText(v); expect('problem' in r, String(v).slice(0, 40)).toBe(true); return (r as { problem: string }).problem; };
    expect(refused('{"last_node_id": 9, "nodes": [], "links": [], "version": 0.4}')).toBe('This is a workflow saved from ComfyUI\'s editor, not the API format: in the editor, choose Workflow › Export (API) and add that file instead.');
    expect(refused('{')).toMatch(/^This is not a workflow in JSON: /);
    for (const v of ['[1, 2]', 'null', '"text"', '42']) expect(refused(v)).toBe('A workflow in API format is a JSON object of nodes, and this is not one.');
    expect(refused('{}')).toBe('The workflow has no nodes.');
    expect(refused(JSON.stringify({ '1': { inputs: {} } }))).toBe('Node "1" is not in API format: each node needs a "class_type" and an "inputs" object.');
    expect(refused(JSON.stringify({ '1': { class_type: 'X', inputs: [] } }))).toMatch(/Node "1" is not in API format/);
    expect(refused(JSON.stringify(Object.fromEntries(Array.from({ length: 501 }, (_, i) => [String(i), { class_type: 'X', inputs: {} }]))))).toBe('The workflow has 501 nodes; at most 500 are taken.');
    expect(refused(JSON.stringify({ '1': { class_type: 'X', inputs: { text: 'x'.repeat(1024 * 1024) } } }))).toBe('The workflow is larger than 1 MB, the most Lattice Aspect takes.');
    for (const v of [undefined, 42, '', '   ', {}]) expect(refused(v)).toBeTruthy();
    expect(() => workflowProblemOrGraph(JSON.parse('['.repeat(5000) + ']'.repeat(5000)))).not.toThrow();
  });

  it('lists every plain input by node, never a link; ints stay ints; prompts, seed, size, steps and the file name start ticked', () => {
    const { settings, more } = discoverSettings(GRAPH);
    expect(more).toBe(0);
    expect(settings.map((s) => `${s.node}/${s.input}:${s.kind}${s.exposed ? '+' : ''}`)).toEqual([
      '3/seed:int+', '3/steps:int+', '3/cfg:float', '3/sampler_name:string', '3/scheduler:string', '3/denoise:float',
      '4/ckpt_name:string', '5/width:int+', '5/height:int+', '5/batch_size:int', '6/text:string+', '7/text:string+', '9/filename_prefix:string+',
      '10/enabled:boolean', '10/sharpen_radius:int',
    ]);
    expect(settings.find((s) => s.node === '6')).toMatchObject({ classType: 'CLIPTextEncode', title: 'Positive prompt', value: 'a lighthouse at dusk, oil painting' });
    expect(settings.find((s) => s.node === '8')).toBeUndefined();
    expect([settingKind('value', 8, 'PrimitiveFloat'), settingKind('value', 8, 'PrimitiveInt')]).toEqual(['float', 'int']);
    expect([settingKind('cfg', 8), settingKind('seed', 8), settingKind('x', 0.5), settingKind('x', [1, 0]), settingKind('x', null)]).toEqual(['float', 'int', 'float', undefined, undefined]);
    // a long or multi-line string reads as text to write; a file name does not
    const long = discoverSettings({ a: { class_type: 'T', inputs: { prompt_2: 'line one\nline two', ckpt: `${'x'.repeat(70)}.safetensors` } } }).settings;
    expect(long.map((s) => [s.input, !!s.long, s.exposed])).toEqual([['prompt_2', true, true], ['ckpt', false, false]]);
  });

  it('sets only the exposed values, each in its own type, and changes nothing else (links included)', () => {
    const exposed = discoverSettings(GRAPH).settings.filter((s) => s.exposed).map((s) => ({ node: s.node, input: s.input }));
    const before = JSON.stringify(GRAPH);
    const { graph, used } = applySettings(GRAPH, [...exposed, { node: '3', input: 'cfg', label: 'Guidance' }], [{ node: '3', input: 'seed', value: 1234 }, { node: '6', input: 'text', value: 'a red fox' }, { node: '3', input: 'cfg', value: 6.5 }]);
    expect(JSON.stringify(GRAPH)).toBe(before);
    expect(graph['3']!.inputs).toEqual({ ...GRAPH['3']!.inputs, seed: 1234, cfg: 6.5 });
    expect(graph['6']!.inputs).toEqual({ text: 'a red fox', clip: ['4', 1] });
    const rest = (g: ApiGraph) => { const c = JSON.parse(JSON.stringify(g)) as ApiGraph; delete c['3']; delete c['6']; return c; };
    expect(rest(graph)).toEqual(rest(GRAPH));
    expect(used.find((u) => u.input === 'cfg')).toEqual({ node: '3', input: 'cfg', label: 'Guidance', value: 6.5 });
    expect(used.find((u) => u.node === '5' && u.input === 'width')).toEqual({ node: '5', input: 'width', label: 'Empty Latent Image · width', value: 512 });
    expect(() => applySettings(GRAPH, exposed, [{ node: '3', input: 'seed', value: 7.5 }])).toThrow('KSampler · seed must be a whole number.');
    expect(() => applySettings(GRAPH, exposed, [{ node: '3', input: 'steps', value: '12' as never }])).toThrow('KSampler · steps must be a whole number.');
    expect(() => applySettings(GRAPH, exposed, [{ node: '4', input: 'ckpt_name', value: 'other.safetensors' }])).toThrow(/is not a setting this workflow's form exposes/);
    expect(() => applySettings(GRAPH, exposed, [{ node: '3', input: 'model', value: 'x' }])).toThrow(/is not a setting this workflow's form exposes/);
    expect(() => applySettings(GRAPH, exposed, [{ node: '6', input: 'text', value: 5 as never }])).toThrow('Positive prompt · text must be some text, at most 65,536 characters.');
  });

  it('reads ComfyUI\'s answers in their own shapes, and lists only files with plain names', () => {
    expect(promptErrorText({ error: { type: 'prompt_outputs_failed_validation', message: 'Prompt outputs failed validation', details: '' }, node_errors: { '4': { errors: [{ message: 'Value not in list', details: "ckpt_name: 'x' not in []" }], class_type: 'CheckpointLoaderSimple' } } })).toBe("Prompt outputs failed validation CheckpointLoaderSimple (node 4): Value not in list: ckpt_name: 'x' not in [].");
    expect(executionErrorText({ node_id: '8', node_type: 'VAEDecode', exception_type: 'RuntimeError', exception_message: 'HIP error\n' })).toBe('VAEDecode (node 8) failed: RuntimeError: HIP error');
    expect(historyOutcome({}, 'p1')).toEqual({ state: 'pending' });
    const files = historyFiles({ '9': { images: [{ filename: 'a.png', subfolder: 'x\\y', type: 'output' }, { filename: '../b.png', subfolder: '', type: 'output' }, { filename: 'c.png', subfolder: '..\\..', type: 'output' }, { filename: 'd.png', subfolder: '', type: 'input' }] }, '12': { gifs: [{ filename: 'v.mp4', subfolder: '', type: 'output' }], text: ['not a file'] } });
    expect(files).toEqual([{ filename: 'a.png', subfolder: 'x\\y', type: 'output', node: '9', kind: 'image' }, { filename: 'v.mp4', subfolder: '', type: 'output', node: '12', kind: 'video' }]);
    expect(withPath(files[0]!, { root: 'F:\\C\\P', mainArg: 'ComfyUI\\main.py' }).path).toBe(path.join('F:\\C\\P', 'ComfyUI', 'output', 'x', 'y', 'a.png'));
    expect(withPath({ ...files[0]!, type: 'temp', subfolder: '' }, { root: 'D:\\ComfyUI', mainArg: 'main.py' }).path).toBe(path.join('D:\\ComfyUI', 'temp', 'a.png'));
    expect(historyOutcome({ p1: { outputs: {}, status: { status_str: 'error', messages: [['execution_interrupted', {}]] } } }, 'p1')).toEqual({ state: 'interrupted', files: [] });
  });
});

describe('workflows: stored, renamed, settings chosen, removed', () => {
  it('keeps each in its own file, refuses a second of the same name, and reads them back after a restart', async () => {
    const s = sandbox();
    const m = media(s);
    expect(fs.existsSync(path.join(s.data, 'local-media'))).toBe(false);
    const w = m.generate.addWorkflow({ name: 'Picture', workflow: JSON.stringify(GRAPH) });
    expect(w).toMatchObject({ name: 'Picture', nodes: 8 });
    expect(fs.existsSync(path.join(s.data, 'local-media', 'workflows', `${w.id}.json`))).toBe(true);
    expect(() => m.generate.addWorkflow({ name: ' picture ', workflow: JSON.stringify(GRAPH) })).toThrow('A workflow named Picture is already added. Choose another name.');
    expect(() => m.generate.addWorkflow({ name: 'Editor', workflow: '{"nodes": [], "links": []}' })).toThrow(/saved from ComfyUI's editor/);
    const chosen = m.generate.updateWorkflow(w.id, { name: 'Lighthouse', settings: [{ node: '6', input: 'text', label: 'Prompt' }, { node: '3', input: 'cfg' }] });
    expect(chosen.settings.filter((x) => x.exposed).map((x) => [x.node, x.input, x.label])).toEqual([['3', 'cfg', undefined], ['6', 'text', 'Prompt']]);
    expect(() => m.generate.updateWorkflow(w.id, { settings: [{ node: '3', input: 'model' }] })).toThrow('Node 3 has no plain input "model" to expose.');
    const again = media(s).generate.report();
    expect(again.workflows.map((x) => [x.name, x.settings.filter((y) => y.exposed).length])).toEqual([['Lighthouse', 2]]);
    expect(m.generate.removeWorkflow(w.id)).toEqual({ removed: w.id });
    expect(media(s).generate.report().workflows).toEqual([]);
  });
});

describe('a run, against the stand-in ComfyUI', () => {
  it('allows regular and Studio submissions by default and shows low commit space only on live runs', async () => {
    let available = 12 * 1024 ** 3;
    const { m, profile, port, w } = await running(sandbox(), { availableCommit: () => available });
    available = 2 * 1024 ** 3;
    for (const start of [() => m.generate.startRun({ profile, workflow: w.id }), () => m.generate.startPrepared({ profile, graph: GRAPH, settings: [], workflow: w.id, workflowName: 'Draft' })]) {
      const run = await start();
      expect(m.generate.getRun(run.id).commitWarning).toContain('2.0 GiB');
      await m.generate.settled(run.id);
      expect(m.generate.getRun(run.id).state).toBe('done');
      expect(m.generate.getRun(run.id).commitWarning).toBeUndefined();
    }
    expect((await standinCalls(port)).prompts).toHaveLength(2);
  });

  it('rechecks commit for normal and Studio submissions after an engine started with room to spare', async () => {
    let available = 12 * 1024 ** 3;
    const { m, profile, port, w } = await running(sandbox(), { availableCommit: () => available }, GRAPH, true);
    available = 2 * 1024 ** 3;
    await expect(m.generate.startRun({ profile, workflow: w.id })).rejects.toThrow('Nothing was sent to ComfyUI AMD');
    await expect(m.generate.startPrepared({ profile, graph: GRAPH, settings: [], workflow: w.id, workflowName: 'Draft' })).rejects.toThrow('commit limit');
    expect((await standinCalls(port)).prompts).toHaveLength(0);
    expect(m.generate.report().runs).toHaveLength(0);
    expect(m.get(profile).state).toBe('running');
    available = 4 * 1024 ** 3;
    const run = await m.generate.startRun({ profile, workflow: w.id });
    await m.generate.settled(run.id);
    expect(m.generate.getRun(run.id).state).toBe('done');
  });

  it('sends the graph with the exposed values set, follows it to done, lists its files with their place on disk, and shows only those', async () => {
    const s = sandbox();
    const { m, profile, port, w } = await running(s);
    expect(m.generate.report().servers).toEqual([{ id: profile, name: 'ComfyUI AMD', port }]);
    const v = await m.generate.startRun({ profile, workflow: w.id, values: [{ node: '3', input: 'seed', value: 1234 }, { node: '6', input: 'text', value: 'a red fox' }] });
    expect(v).toMatchObject({ state: 'running', profileName: 'ComfyUI AMD', workflowName: 'Picture', limitMin: 20, promptId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(m.generate.following).toBe(true);
    expect(m.generate.report().servers[0]!.busy).toBe(v.id);
    await m.generate.settled(v.id);
    const done = m.generate.getRun(v.id);
    const file = path.join(s.root, 'ComfyUI', 'output', 'lattice', 'test_00001_.png');
    expect(done).toMatchObject({ state: 'done', files: [{ filename: 'test_00001_.png', subfolder: 'lattice', type: 'output', node: '9', kind: 'image', path: file }] });
    expect(done.urls).toEqual([`/api/local-media/runs/${v.id}/view?filename=test_00001_.png&subfolder=lattice&type=output`]);
    expect(done.settings.find((x) => x.input === 'seed')).toMatchObject({ value: 1234 });
    expect(m.generate.following).toBe(false);
    // ComfyUI got the graph with those two values and nothing else changed
    const got = (await standinCalls(port)).prompts[0]!.prompt;
    expect(got['3']!.inputs.seed).toBe(1234);
    expect(got['6']!.inputs.text).toBe('a red fox');
    expect({ ...got, '3': undefined, '6': undefined }).toEqual({ ...GRAPH, '3': undefined, '6': undefined });
    expect(got['3']!.inputs.model).toEqual(['4', 0]);
    // the file, through ComfyUI's /view: a picture, streamed, with its own type
    const r = await m.generate.view(v.id, { filename: 'test_00001_.png', subfolder: 'lattice', type: 'output' });
    expect([r.status, r.headers.get('content-type'), r.headers.get('content-security-policy')]).toEqual([200, 'image/png', "default-src 'none'; sandbox"]);
    expect([...new Uint8Array(await r.arrayBuffer()).slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    // anything the run did not name is refused before ComfyUI is asked
    const viewsBefore = (await standinCalls(port)).views.length;
    for (const q of [{ filename: 'test_00002_.png', subfolder: 'lattice', type: 'output' }, { filename: 'test_00001_.png', subfolder: '', type: 'output' }, { filename: 'test_00001_.png', subfolder: 'lattice', type: 'temp' }, { filename: '..\\..\\main.py', subfolder: 'lattice', type: 'output' }]) await expect(m.generate.view(v.id, q)).rejects.toThrow('That run did not name that file, so it is not shown.');
    await expect(m.generate.view('a1b2c3d4', { filename: 'test_00001_.png', subfolder: 'lattice', type: 'output' })).rejects.toThrow('There is no run with that id.');
    expect((await standinCalls(port)).views.length).toBe(viewsBefore);
    // kept in runs.json, read back by a new instance (its files are on disk; not shown while that ComfyUI is not ours now)
    const later = media(s).generate.getRun(v.id);
    expect(later).toMatchObject({ state: 'done', files: [{ path: file }], viewNote: 'Start ComfyUI AMD again to see it here; the file is on disk where listed.' });
    expect(later.urls).toBeUndefined();
  });

  it('a file over the size cap is refused, and ComfyUI\'s refusal and its execution error are the run\'s failure text', async () => {
    const s = sandbox();
    const { m, profile } = await running(s, { viewMaxBytes: 100 });
    const ok = await m.generate.startRun({ profile, workflow: m.generate.report().workflows[0]!.id });
    await m.generate.settled(ok.id);
    await expect(m.generate.view(ok.id, m.generate.getRun(ok.id).files[0]!)).rejects.toThrow(/The file is larger than 0 MB, the most shown here; it is at .*test_00001_\.png\./);
    const refuse = m.generate.addWorkflow({ name: 'Refused', workflow: JSON.stringify({ ...GRAPH, '4': { class_type: 'StandinRefuse', inputs: { ckpt_name: 'missing.safetensors' } } }) });
    const r1 = await m.generate.startRun({ profile, workflow: refuse.id });
    expect(r1).toMatchObject({ state: 'failed', failure: "ComfyUI refused the workflow: Prompt outputs failed validation StandinRefuse (node 4): Value not in list: ckpt_name: 'missing.safetensors' not in ['stand-in.safetensors']." });
    expect(r1.promptId).toBeUndefined();
    const fail = m.generate.addWorkflow({ name: 'Fails', workflow: JSON.stringify({ ...GRAPH, '50': { class_type: 'StandinFail', inputs: {} } }) });
    const r2 = await m.generate.startRun({ profile, workflow: fail.id });
    expect(r2.state).toBe('running');
    await m.generate.settled(r2.id);
    expect(m.generate.getRun(r2.id)).toMatchObject({ state: 'failed', failure: 'StandinFail (node 50) failed: torch.OutOfMemoryError: HIP out of memory. Tried to allocate 2.00 GiB' });
  });

  it('one run at a time per ComfyUI; Cancel and the time limit ask ComfyUI to interrupt it and take it out of the queue', async () => {
    const s = sandbox();
    const { m, profile, port } = await running(s, { minuteMs: 300 }, slow(8000));
    const wf = m.generate.report().workflows[0]!.id;
    const a = await m.generate.startRun({ profile, workflow: wf, limitMin: 30 });
    await expect(m.generate.startRun({ profile, workflow: wf })).rejects.toThrow('ComfyUI AMD is already running Picture. Wait for it to finish or cancel it: one run at a time goes to each ComfyUI.');
    const cancelled = await m.generate.cancel(a.id);
    expect(cancelled).toMatchObject({ state: 'stopped', detail: expect.stringMatching(/^Cancelled after \d+ s: Lattice Aspect asked ComfyUI to interrupt it\.$/) });
    await expect(m.generate.cancel(a.id)).rejects.toThrow('That run is stopped, so there is nothing to cancel.');
    // its time limit: one "minute" is 300 ms here
    const b = await m.generate.startRun({ profile, workflow: wf, limitMin: 1 });
    await m.generate.settled(b.id);
    expect(m.generate.getRun(b.id)).toMatchObject({ state: 'stopped', detail: 'Stopped at its 1-minute limit: Lattice Aspect asked ComfyUI to interrupt it.' });
    const calls = await standinCalls(port);
    expect(calls.interrupts).toEqual([{ prompt_id: a.promptId }, { prompt_id: b.promptId }]);
    expect(calls.queue).toEqual([{ delete: [a.promptId] }, { delete: [b.promptId] }]);
    await expect(m.generate.startRun({ profile, workflow: wf, limitMin: 121 })).rejects.toThrow('The time limit must be a whole number of minutes from 1 to 120.');
    expect(m.generate.following).toBe(false);
  });

  it('the memory guard ending ComfyUI fails the run with its reason; so does the owner\'s Stop; and a stopped or paused one takes none', async () => {
    const s = sandbox(), readings: number[] = [];
    const gate = { held: undefined as string | undefined };
    const { m, profile } = await running(s, { availableMemory: () => readings.shift() ?? 40 * GIB, pause: { holding: () => gate.held } }, slow(8000));
    const wf = m.generate.report().workflows[0]!.id;
    const a = await m.generate.startRun({ profile, workflow: wf });
    readings.push(0.2 * GIB, 0.1 * GIB);
    await m.guardTick(); await m.guardTick();
    expect(m.generate.getRun(a.id)).toMatchObject({ state: 'failed', failure: expect.stringMatching(/^The memory guard ended ComfyUI AMD at .*: the PC had 0\.1 GiB of RAM available, under the 4\.0 GiB floor, at 2 readings in a row\.$/) });
    await expect(m.generate.startRun({ profile, workflow: wf })).rejects.toThrow('ComfyUI AMD is not running. Start it on the Servers tab first.');
    expect(m.generate.report().servers).toEqual([]);
    await m.start(profile);
    await m.settled(profile);
    const b = await m.generate.startRun({ profile, workflow: wf });
    await m.stop(profile);
    expect(m.generate.getRun(b.id)).toMatchObject({ state: 'failed', failure: 'ComfyUI AMD was stopped before the run finished.' });
    await m.start(profile);
    await m.settled(profile);
    gate.held = 'Pause everything is on.';
    await expect(m.generate.startRun({ profile, workflow: wf })).rejects.toThrow('Pause everything is on. Nothing was sent to ComfyUI AMD.');
  }, 30_000);

  it('keeps the last 20 runs, and a run left in flight by a restart reads as failed', async () => {
    const s = sandbox();
    const old = (i: number): MediaRunRecord => ({ id: `0000000${i.toString(16)}`.slice(-8), profile: 'a1b2c3d4', profileName: 'Old', install: 'b1b2c3d4', workflow: 'c1c2c3d4', workflowName: `Old ${i}`, state: i === 0 ? 'running' : 'done', startedAt: new Date(2026, 10, 1, 0, i).toISOString(), limitMin: 20, settings: [], files: [] });
    write(path.join(s.data, 'local-media', 'runs.json'), JSON.stringify({ version: 1, runs: Array.from({ length: 20 }, (_, i) => old(i)) }));
    const { m, profile, w } = await running(s);
    expect(m.generate.getRun('00000000')).toMatchObject({ state: 'failed', failure: 'Lattice Aspect ended while it ran, and ComfyUI with it; any file it wrote is in its output folder.' });
    const v = await m.generate.startRun({ profile, workflow: w.id });
    await m.generate.settled(v.id);
    const runs = m.generate.report().runs;
    expect(runs).toHaveLength(20);
    expect(runs[0]!.id).toBe(v.id);
    expect(runs.map((r) => r.workflowName)).not.toContain('Old 19');
    expect((JSON.parse(fs.readFileSync(path.join(s.data, 'local-media', 'runs.json'), 'utf8')) as { runs: unknown[] }).runs).toHaveLength(20);
  });
});

describe('the Generate tab\'s routes', () => {
  it('every change needs the page key, the approval token and the Origin; a view only what the run named', async () => {
    const s = sandbox(), h = testApp();
    h.ctx.localMedia = media(s, { dataDir: h.config.dataDir });
    const headers = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    expect((await call(h.app, 'GET', '/api/local-media/generate')).json).toMatchObject({ workflows: [], runs: [], servers: [], limits: { maxBytes: 1024 * 1024, maxNodes: 500, runLimitDefaultMin: 20, runLimitMaxMin: 120, keepRuns: 20 } });
    expect((await call(h.app, 'GET', '/api/local-media/generate', undefined, NO_PAGE_KEY)).status).toBe(403);
    const posts: Array<[string, unknown]> = [['/api/local-media/workflows', { name: 'Picture', workflow: JSON.stringify(GRAPH) }], ['/api/local-media/workflows/a1b2c3d4', { name: 'x' }], ['/api/local-media/workflows/a1b2c3d4/delete', {}], ['/api/local-media/runs', {}], ['/api/local-media/runs/a1b2c3d4/cancel', {}]];
    for (const [url, body] of posts) {
      expect((await call(h.app, 'POST', url, body, { ...headers, ...NO_PAGE_KEY })).status, url).toBe(403);
      expect((await call(h.app, 'POST', url, body, { origin: 'http://127.0.0.1:4871' })).status, url).toBe(403);
      expect((await call(h.app, 'POST', url, body, { 'x-agentic-os-approval': h.ctx.orchestration.approvalToken })).status, url).toBe(403);
    }
    expect(fs.existsSync(path.join(h.config.dataDir, 'local-media'))).toBe(false);
    const editor = await call(h.app, 'POST', '/api/local-media/workflows', { name: 'Editor', workflow: '{"nodes": [], "links": []}' }, headers);
    expect([editor.status, editor.json.error]).toEqual([400, 'This is a workflow saved from ComfyUI\'s editor, not the API format: in the editor, choose Workflow › Export (API) and add that file instead.']);
    const big = await call(h.app, 'POST', '/api/local-media/workflows', { name: 'Big', workflow: 'x'.repeat(4 * 1024 * 1024 + 1) }, headers);
    expect([big.status, big.json.code]).toEqual([413, 'TOO_LARGE']);
    const added = await call(h.app, 'POST', '/api/local-media/workflows', { name: 'Picture', workflow: JSON.stringify(GRAPH) }, headers);
    expect(added.status).toBe(200);
    const wid = added.json.id as string;
    expect((await call(h.app, 'POST', `/api/local-media/workflows/${wid}`, { name: 'Lighthouse' }, headers)).json).toMatchObject({ name: 'Lighthouse' });
    const none = await call(h.app, 'POST', '/api/local-media/runs', { profile: 'a1b2c3d4', workflow: wid }, headers);
    expect([none.status, none.json.error]).toEqual([404, 'There is no ComfyUI profile with that id.']);
    expect((await call(h.app, 'POST', '/api/local-media/runs/zzzz/cancel', {}, headers)).status).toBe(404);
    const view = await h.app.request('http://127.0.0.1:4871/api/local-media/runs/a1b2c3d4/view?filename=x.png&subfolder=&type=output', { headers: { cookie: pageCookieOf(h.ctx) } });
    expect(view.status).toBe(404);
    expect((await h.app.request('http://127.0.0.1:4871/api/local-media/runs/a1b2c3d4/view?filename=x.png&subfolder=&type=output', { headers: { cookie: '' } })).status).toBe(403);
    expect((await call(h.app, 'POST', `/api/local-media/workflows/${wid}/delete`, {}, headers)).json).toEqual({ removed: wid });
    expect(children).toHaveLength(0);
  });
});
