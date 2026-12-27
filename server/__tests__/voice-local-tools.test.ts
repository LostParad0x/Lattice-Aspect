import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, waitFor } from './helpers.js';
import { redactSecrets } from '../agents/redact.js';
import { LocalMedia } from '../local-media/service.js';
import { ModelLibrary, type DriveSpace } from '../local/models.js';
import { OneClick, type OneClickSteps } from '../local/oneclick.js';
import { localCatalog, localDetector, localHardware, oneClickDeps } from '../local/routes.js';
import type { HardwareProfiler } from '../local/hardware.js';
import type { BackendDetector } from '../local/detect.js';
import { ACTION_BY_NAME, plannerTools } from '../voice/actions.js';
import { VoiceCall, type CallOutput } from '../voice/call.js';
import { TurnWatcher } from '../voice/jobs.js';
import type { Planner } from '../voice/planner.js';
import { handoffGuide, interpreterGuide } from '../voice/router.js';
import { BrainPlanner } from '../voice/talk/brain-planner.js';
import { LOCAL_PARAGRAPH, brainSystem } from '../voice/talk/brain/system.js';
import { brainTools } from '../voice/talk/brain/tools.js';
import type { BrainAskHandlers, BrainStartOptions, VoiceBrain } from '../voice/talk/types.js';
import { LOCAL_MODEL_TOOLS, MEDIA_TOOLS } from '../../shared/local-agent-tools.js';
import { RECIPES } from '../../shared/local-media-recipes.js';
import { MINIMAX_H3_T2V as H3 } from '../../shared/local-media-recipe-h3.js';
import { ownRecipeId } from '../../shared/local-media-own.js';
import type { ApiGraph } from '../../shared/local-media-generate.js';
import { ONECLICK_STEPS } from '../../shared/local-oneclick.js';
import type { GpuFact, HardwareProfile } from '../../shared/local-hardware.js';
import type { ModuleId } from '../../shared/modules.js';
import { DEFAULT_VOICE_SETTINGS } from '../../shared/voice.js';

/**
 * The voice operating Local models and Image and video (2026-11-23; server/voice/local-actions.ts). A voice talk call with a
 * scripted brain (what a Codex or Claude brain does, with no process), whose tool calls go through the call's own tool():
 * The owner asks for a model and for a picture, and the brain searches, opens, downloads, sets up and makes pictures against
 * stand-ins only. ComfyUI is fixtures/fake-comfyui.cjs on a free port (no real ComfyUI, model or card), Hugging Face is an
 * HTTP server on 127.0.0.1 this file starts, the hardware and detection are stand-ins, the one-press run's steps are
 * stand-ins. No real call, agent, speech server, model server or network; every folder the test's own.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const COMFY = path.join(here, 'fixtures', 'fake-comfyui.cjs');
const GIB = 1024 ** 3;
const PC = { door: false, pageId: 'pagepagepagepage07' };
const LOCAL = [...MEDIA_TOOLS, ...LOCAL_MODEL_TOOLS] as string[];
const cleanup: Array<() => unknown> = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } }
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) { try { c.kill(); } catch { /* gone */ } }
});

const write = (file: string, text = '') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const freePort = async () => { const s = net.createServer(); await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); const p = (s.address() as net.AddressInfo).port; await new Promise<void>((r) => s.close(() => r())); return p; };
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function comfyFolder(): string {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'lat-v-')), root = path.join(dir, 'ComfyUI_windows_portable');
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  write(path.join(root, 'python_embeded', 'python.exe'), 'not a real python');
  write(path.join(root, 'ComfyUI', 'main.py'), '# stand-in main.py\n');
  fs.mkdirSync(path.join(root, 'ComfyUI', 'comfy'), { recursive: true });
  write(path.join(root, 'ComfyUI', 'comfyui_version.py'), '__version__ = "0.42.1"\n');
  return root;
}
const H3_FILES = Object.fromEntries(['diffusion_models', 'text_encoders', 'vae', 'loras'].map((f) => [f, H3.files.filter((x) => x.folder === f).map((x) => x.name)]));
const BOTH = { ...H3_FILES, diffusion_models: [...H3_FILES.diffusion_models!, 'z_image_turbo_bf16.safetensors'], text_encoders: [...H3_FILES.text_encoders!, 'qwen_3_4b.safetensors'], vae: [...H3_FILES.vae!, 'ae.safetensors'] };
/** One of the owner's own workflows ("Yours" in the Studio), as local-agent-tools.test.ts adds it: a picture whose diffusion
 * model is one the stand-in's UNETLoader lists. */
const OWN: ApiGraph = {
  '1': { class_type: 'UNETLoader', inputs: { unet_name: 'z_image_turbo_bf16.safetensors', weight_dtype: 'default' }, _meta: { title: 'Load Diffusion Model' } },
  '3': { class_type: 'KSampler', inputs: { seed: 42, steps: 20, cfg: 8, sampler_name: 'euler', scheduler: 'normal', denoise: 1, model: ['1', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] }, _meta: { title: 'KSampler' } },
  '5': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 384, batch_size: 1 }, _meta: { title: 'Empty Latent Image' } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: 'a lighthouse at dusk, oil painting', clip: ['1', 1] }, _meta: { title: 'Positive prompt' } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['1', 1] }, _meta: { title: 'Negative prompt' } },
  '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['1', 2] }, _meta: { title: 'VAE Decode' } },
  '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'Fox_Portrait', images: ['8', 0] }, _meta: { title: 'Save Image' } },
};
const standin = (_command: string, args: string[], options: SpawnOptions) => {
  const c = nodeSpawn(process.execPath, [COMFY, ...args], { ...options, env: { ...options.env, STANDIN_MODE: 'ok', STANDIN_LIFE_MS: '30000', STANDIN_MODELS: JSON.stringify(BOTH) } });
  children.push(c);
  return c;
};

const gpu: GpuFact = { id: 'nvidia-2702', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: null, deviceId: '2702', driver: null, integrated: { value: false, source: 'vulkaninfo' }, dedicatedTotalBytes: { value: 16 * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: 2 * GIB, source: 'gpu-counters' }, dedicatedFreeBytes: { value: 14 * GIB, source: 'gpu-counters' } };
const NV16: HardwareProfile = { at: new Date().toISOString(), tookMs: 1, platform: 'win32', gpus: [gpu], left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] };
const DRIVE: DriveSpace = { freeBytes: 500 * GIB, totalBytes: 1000 * GIB };

// ------------------------------------------------------------------------------------------------ a stand-in Hugging Face

const REPO = 'someone/Tiny-8B-GGUF', REV = 'c'.repeat(40);
function gguf(fill: number, seed: number): Buffer {
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
  const kv: Array<[string, Buffer]> = [
    ['general.architecture', Buffer.concat([u32(8), str('llama')])], ['llama.block_count', Buffer.concat([u32(4), u32(32)])], ['llama.context_length', Buffer.concat([u32(4), u32(131072)])],
    ['llama.embedding_length', Buffer.concat([u32(4), u32(4096)])], ['llama.attention.head_count', Buffer.concat([u32(4), u32(32)])], ['llama.attention.head_count_kv', Buffer.concat([u32(4), u32(8)])],
    ['tokenizer.ggml.tokens', Buffer.concat([u32(9), u32(8), u64(500_000)])],
  ];
  const parts: Buffer[] = [Buffer.from('GGUF'), u32(3), u64(291), u64(kv.length)];
  for (const [k, v] of kv) parts.push(str(k), v);
  return Buffer.concat([...parts, Buffer.from(Array.from({ length: fill }, (_, i) => (i * seed + seed) & 0xff))]);
}
const Q8 = gguf(70_000, 5);
async function hub(): Promise<string> {
  const listing = { id: REPO, sha: REV, gated: false, tags: ['gguf', 'license:mit'], gguf: { total: 8_030_261_248, architecture: 'llama', context_length: 131072 }, siblings: [{ rfilename: 'Tiny-8B-Q8_0.gguf', size: Q8.length, lfs: { sha256: sha(Q8), size: Q8.length } }] };
  const server = http.createServer((req, res) => {
    const p = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    const json = (b: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(b));
    if (p === '/api/models') return void json([{ _id: '1', id: REPO, author: 'someone', gated: false, downloads: 7, likes: 1, gguf: listing.gguf, tags: ['gguf'], pipeline_tag: 'text-generation' }]);
    if (p === `/api/models/${REPO}`) return void json(listing);
    if (p.startsWith(`/${REPO}/resolve/${REV}/`)) return void res.writeHead(302, { location: '/storage/q8' }).end();
    if (p === '/storage/q8') {
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? ''), start = m ? Number(m[1]) : 0, end = m && m[2] ? Math.min(Number(m[2]), Q8.length - 1) : Q8.length - 1, part = Q8.subarray(start, end + 1);
      return void res.writeHead(m ? 206 : 200, { 'content-length': part.length, ...(m ? { 'content-range': `bytes ${start}-${end}/${Q8.length}` } : {}) }).end(part);
    }
    res.writeHead(404).end();
  });
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as net.AddressInfo).port)));
  cleanup.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return `http://127.0.0.1:${port}`;
}

// ------------------------------------------------------------------------------------------------ the call and its brain

interface Turn { prompt: string; tool(name: string, args?: unknown): Promise<Record<string, any>>; say(text: string): void }

/** What a Codex or Claude brain does, with no process: a script per request, its tool calls through the call's tool(). */
class ScriptedBrain implements VoiceBrain {
  options?: BrainStartOptions;
  readonly errors: unknown[] = [];
  readonly asks: string[] = [];
  readonly turns: Array<(t: Turn) => Promise<void> | void> = [];
  async start(o: BrainStartOptions): Promise<void> { this.options = o; }
  async ask(text: string, on: BrainAskHandlers): Promise<{ text: string }> {
    this.asks.push(text);
    let out = '';
    const turn: Turn = { prompt: text, tool: async (name, args = {}) => { on.tool(name); return JSON.parse(await this.options!.call(name, args)) as Record<string, any>; }, say: (t) => { out += t; on.text(t); } };
    try { await (this.turns.shift() ?? (() => undefined))(turn); } catch (err) { this.errors.push(err); throw err; }
    return { text: out };
  }
  async stop(): Promise<void> { /* nothing runs */ }
}

/** The call's voice, recorded: what the app says (its results, its questions, followed work ending), each question played. */
class RecordingOutput implements CallOutput {
  readonly said: string[] = [];
  say(text: string): boolean { this.said.push(text); return true; }
  question(text: string): Promise<boolean> { this.said.push(text); return Promise.resolve(true); }
  stream(): void { /* the brain's own words: not checked here */ }
  tool(): void { /* acknowledgement clip */ }
  finished(): void { /* nothing buffered */ }
  context(): void { /* quiet context */ }
  mute(): boolean { return true; }
  async cut(): Promise<boolean> { return false; }
}

async function fixture(o: { hubBase?: string; modulesOff?: ModuleId[]; install?: boolean; media?: Partial<ConstructorParameters<typeof LocalMedia>[0]> } = {}) {
  const h = testApp(o.modulesOff ? { modulesOff: o.modulesOff } : { modulesOn: ['local-models', 'local-media'] });
  void h.ctx.rooms.stop();
  if (h.ctx.localMedia) {
    await h.ctx.localMedia.shutdown();
    const media = new LocalMedia({ dataDir: h.config.dataDir, pause: h.ctx.pause, spawn: standin, pollMs: 100, graceMs: 500, guardEveryMs: 60_000, followEveryMs: 50, commandLineOf: async () => null, quickPorts: [await freePort()], library: () => h.ctx.localModels, ...o.media });
    cleanup.push(() => media.shutdown());
    h.ctx.localMedia = media;
    if (o.install !== false) await media.addInstalls({ folder: comfyFolder() });
  }
  if (h.ctx.localModels) {
    localHardware(h.ctx, { latest: () => NV16, read: async () => NV16 } as unknown as HardwareProfiler);
    localDetector(h.ctx, { latest: () => null, check: async () => null, busy: () => false } as unknown as BackendDetector);
    await h.ctx.localModels.shutdown();
    const lib = new ModelLibrary({ dataDir: h.config.dataDir, pause: h.ctx.pause, drive: async () => DRIVE, allowLoopbackHttp: true, ...(o.hubBase ? { hubBase: o.hubBase } : {}) });
    cleanup.push(() => lib.shutdown());
    h.ctx.localModels = lib;
  }
  const brain = new ScriptedBrain();
  const offered = (id: ModuleId) => h.ctx.modules.on(id);
  const output = new RecordingOutput();
  const call = new VoiceCall(PC, {
    ctx: h.ctx, planner: new BrainPlanner({ brain, offered }),
    settings: () => ({ ...DEFAULT_VOICE_SETTINGS, enabled: true }), scrub: (s) => redactSecrets(s), authorized: () => null, usageView: () => ({}), changed: () => undefined, uiTimeoutMs: 300, output,
  }, { seconds: 3600, by: 'call_limit' });
  call.connected();
  cleanup.push(async () => { call.abandonWork(); await call.settled(); expect(brain.errors).toEqual([]); });
  /** The owner says something: heard, then handled as one request, to its end. */
  const speak = async (text: string) => { call.hear('you', text); call.request(text); await call.settled(); };
  const heard = (re: RegExp) => waitFor(() => output.said.find((s) => re.test(s)), 30_000);
  return { h, brain, output, call, speak, heard, offered };
}

// ------------------------------------------------------------------------------------------------ what the brain is given

describe('the thirteen reach the voice talk brain, through its own catalog', () => {
  it('both brains take one list (brainTools): the thirteen with their modules on, none of a module that is off; never on GPT-Live', async () => {
    const names = (on?: (id: ModuleId) => boolean) => brainTools(on).map((t) => t.name);
    expect(names().filter((n) => LOCAL.includes(n))).toEqual(LOCAL);
    expect(names((id) => id !== 'local-media').filter((n) => LOCAL.includes(n))).toEqual([...LOCAL_MODEL_TOOLS]);
    expect(names((id) => id !== 'local-media' && id !== 'local-models').some((n) => LOCAL.includes(n))).toBe(false);
    // GPT-Live: not in its handoff guide, its interpreter, Hermes's list, or the Responses list it would be given
    for (const name of LOCAL) {
      expect(handoffGuide().includes(`- ${name}`), name).toBe(false);
      expect(interpreterGuide().includes(`- ${name}`), name).toBe(false);
      expect(plannerTools(undefined, 'live').some((t) => t.name === name), name).toBe(false);
    }
    // each as the brain sees it: a JSON-Schema object that takes no unknown field, parsed strictly by the call
    for (const name of LOCAL) {
      const t = brainTools().find((x) => x.name === name)!, a = ACTION_BY_NAME.get(name)!;
      expect([name, t.parameters.type, t.parameters.additionalProperties, '$schema' in t.parameters]).toEqual([name, 'object', false, false]);
      expect([name, a.talk, a.module]).toEqual([name, true, name.startsWith('media_') ? 'local-media' : 'local-models']);
      expect([name, a.args.safeParse({ nonsense: 1 }).success]).toEqual([name, false]);
      expect([name, a.risk]).toEqual([name, ['media_models', 'media_result', 'local_models_status', 'local_models_search', 'local_models_open', 'local_models_compare', 'local_models_progress'].includes(name) ? 'read' : 'standard']);
    }
    // nothing waits on voice: the result and progress reads take no wait
    expect(brainTools().find((x) => x.name === 'media_result')!.parameters.properties).not.toHaveProperty('wait_seconds');
    expect(brainTools().find((x) => x.name === 'local_models_progress')!.parameters.properties).not.toHaveProperty('wait_seconds');
  });

  it('the instructions say what it can do only when those tools are listed; usage (the 2026-11-13 rule) measured', async () => {
    const f = await fixture();
    f.brain.turns.push((t) => t.say('Hi.'));
    await f.speak('hello there');
    expect(f.brain.options!.system).toBe(brainSystem({ local: true }));
    expect(f.brain.options!.system.endsWith(LOCAL_PARAGRAPH)).toBe(true);
    expect(LOCAL_PARAGRAPH).toMatch(/wait for the owner's yes/);
    // with both modules off: no tool and no paragraph
    const off = await fixture({ modulesOff: ['local-models', 'local-media'] });
    off.brain.turns.push((t) => t.say('Hi.'));
    await off.speak('hello there');
    expect(off.brain.options!.system).toBe(brainSystem());
    expect(off.brain.options!.tools.some((t) => LOCAL.includes(t.name))).toBe(false);
    // what a call's brain carries for them, every turn: the fifteen definitions and the paragraph
    const defs = JSON.stringify(f.brain.options!.tools.filter((t) => LOCAL.includes(t.name))).length;
    const all = JSON.stringify(f.brain.options!.tools).length, before = JSON.stringify(off.brain.options!.tools).length;
    const download = JSON.stringify(f.brain.options!.tools.filter((t) => t.name === 'media_download')).length;
    const team = JSON.stringify(f.brain.options!.tools.filter((t) => t.name === 'local_models_add_to_team')).length;
    console.log(`[voice local tools] the brain's tool definitions: ${before} bytes before, ${all} with the fifteen (+${defs} bytes, about ${Math.round(defs / 4)} tokens; media_download ${download} and local_models_add_to_team ${team} of them); the instructions: +${LOCAL_PARAGRAPH.length} characters (about ${Math.round(LOCAL_PARAGRAPH.length / 4)} tokens)`);
    // 7,000 for the thirteen; media_download (2026-11-23, Creative Studio's Download the missing files) adds about 540 and
    // local_models_add_to_team (2026-11-23, a running model joins the team) about 450: 7,521 when the two were merged;
    // local_models_setup's card (2026-11-23, list 3 real use: the model on the card the owner chooses) about 100: 7,624;
    // local_models_compare (2026-11-25, Model Intelligence slice 3) adds 435: 8,100. 2026-12-26, five more video
    // models: 8,091, since only media_create writes the recipe ids out now
    expect(defs).toBeLessThan(8_200);
    expect(download).toBeLessThan(600);
    expect(team).toBeLessThan(550);
    expect(LOCAL_PARAGRAPH.length).toBeLessThan(1_100);
  }, 60_000);

  it('a GPT-Live call refuses them: there is no such tool there', async () => {
    const h = testApp({ modulesOn: ['local-models', 'local-media'] });
    void h.ctx.rooms.stop();
    let out: unknown;
    const planner: Planner = { run: async (_input, exec) => { out = await exec('local_models_status', {}); return { text: '' }; } };
    const live = new VoiceCall(PC, { ctx: h.ctx, planner, settings: () => ({ ...DEFAULT_VOICE_SETTINGS, enabled: true }), scrub: (s) => s, authorized: () => null, usageView: () => ({}), changed: () => undefined, uiTimeoutMs: 300 }, { seconds: 3600, by: 'call_limit' });
    live.connected();
    cleanup.push(async () => { live.abandonWork(); await live.settled(); });
    live.hear('you', 'what models are running');
    live.request('what models are running');
    await live.settled();
    expect(out).toEqual({ status: 'failed', error: 'There is no tool called local_models_status.' });
    expect(await live.bridge('media_models', {})).toMatchObject({ status: 'refused', say: expect.stringMatching(/^There is no action called media_models/) });
  });
});

describe('followed work (jobs.ts): said once when it ends, through the watcher an agent\'s turn uses', () => {
  it('a line once it ends, nothing while under way, nothing for work gone or cancelled; async reads; stop() ends the following, not the work', async () => {
    const said: string[] = [];
    const w = new TurnWatcher({ state: () => undefined, lastSaid: () => undefined }, (t) => said.push(t), { everyMs: 60_000 });
    let picture: string | null = null, reads = 0;
    w.follow({ key: 'media-1', poll: () => picture });
    w.follow({ key: 'download-1', poll: async () => { reads += 1; return reads < 2 ? null : 'The download finished.'; } });
    w.follow({ key: 'gone', poll: () => undefined });
    w.follow({ key: 'broken', poll: () => { throw new Error('unreadable'); } });
    expect(w.size).toBe(4);
    w.tick();
    await new Promise((r) => setImmediate(r));
    expect(said).toEqual([]);
    expect(w.size).toBe(2);
    picture = 'The picture is ready.';
    w.tick();
    await new Promise((r) => setImmediate(r));
    expect(said).toEqual(['The picture is ready.', 'The download finished.']);
    expect(w.size).toBe(0);
    // stopped (the call ended): nothing more is said, whatever the work does
    w.follow({ key: 'setup-1', poll: () => 'Set up.' });
    w.stop();
    w.tick();
    expect(said).toHaveLength(2);
  });
});

// ------------------------------------------------------------------------------------------------ by voice

describe('"find a local model that can hold a large project context", by voice', () => {
  it('search and open come back short, with the pick; the download is asked with its size and folder, runs on the owner\'s yes, and the call says when it finished', async () => {
    const f = await fixture({ hubBase: await hub() });
    let opened: Record<string, any> | undefined;
    f.brain.turns.push(async (t) => {
      const found = await t.tool('local_models_search', { term: 'tiny' });
      expect(found).toMatchObject({ status: 'answer', say: 'Found 1 on Hugging Face for "tiny"; the top ones are Tiny-8B.', data: { results: [{ repo: REPO, downloads: 7, size: '8.0B parameters', context: 131072 }] } });
      opened = await t.tool('local_models_open', { repo: REPO });
      t.say('Tiny 8B fits: the app would pick Q8.');
    });
    await f.speak('find me a local model that can hold a large project context');
    // the brief form: the pick with its size, the window it holds on this card and what the app would pick; not a table
    expect(opened).toMatchObject({ status: 'answer', data: { repo: REPO, revision: REV, window_max: 131072, pick: '/Tiny-8B-Q8_0', choices: [{ choice: '/Tiny-8B-Q8_0', label: 'Q8_0' }] } });
    // "Can it run here?" (2026-11-24): the shared words first (shared/local-assessment-view.ts spokenAnswer), then the pick
    expect(opened!.say).toMatch(/^It should run on your RTX 4080 SUPER at [\d,]+ tokens\. That's an estimate: nobody has measured it on this card\. The app would pick Q8_0: \d+ megabytes?, holding [\d,]+ tokens( on the .+)?\. The model itself holds up to 131,072 tokens\.$/);
    expect(opened!.data).toMatchObject({ can_run: { verdict: 'likely-compatible' }, how_well: { kind: 'not-measured', figure: null } });
    expect(opened!.data.choices.length).toBeLessThanOrEqual(3);
    // 2,000 before slice 1; the assessment's can_run, how, how_well, sources and fresh add at most about 1.5 KB
    expect(JSON.stringify(opened).length).toBeLessThan(3_500);
    // the download: asked first, in the app's words, with its size and where it goes; nothing has started
    let asked: Record<string, any> | undefined;
    f.brain.turns.push(async (t) => { asked = await t.tool('local_models_download', { repo: REPO, revision: REV, choice: '/Tiny-8B-Q8_0' }); });
    await f.speak('get that one');
    expect(asked).toMatchObject({ status: 'needs-confirmation', pendingId: expect.any(String) });
    expect(asked!.say).toMatch(/^Download Tiny-8B \(Q8_0\), \d+ megabytes?, into the models folder on drive [A-Z] \([\d.]+ gigabytes free\)\? Say yes to confirm, or press Confirm\.$/);
    expect(f.output.said).toContain(asked!.say);
    expect(f.h.ctx.localModels!.setView()).toBeNull();
    // the owner's yes: it starts, the brain is told so, and the call follows it to its end
    let yes: Record<string, any> | undefined;
    f.brain.turns.push(async (t) => { yes = await t.tool('confirm_pending', {}); t.say('Downloading now.'); });
    await f.speak('yes, go ahead');
    expect(yes).toMatchObject({ status: 'done', say: expect.stringMatching(/^Downloading Tiny-8B \(Q8_0\), \d+ megabytes?\. The app will say when it finishes\.$/) });
    const line = await f.heard(/^The download of Tiny-8B \(Q8_0\) finished/);
    expect(line).toMatch(/^The download of Tiny-8B \(Q8_0\) finished: \d+ megabytes? in the models folder on drive [A-Z]\.$/);
    expect(fs.readFileSync(path.join(f.h.config.paths!.home, 'Lattice Aspect', 'models', 'someone--Tiny-8B-GGUF', 'Tiny-8B-Q8_0.gguf')).equals(Q8)).toBe(true);
    // the next request knows it finished
    f.brain.turns.push((t) => t.say('It finished.'));
    await f.speak('is it done yet');
    expect(f.brain.asks.at(-1)).toMatch(/Done earlier in this call: .*The download of Tiny-8B \(Q8_0\) finished/);
  }, 120_000);

  it('the one-press setup is asked with what it downloads and its window, runs on the yes, and the call says when it is set up; status is short', async () => {
    const f = await fixture();
    const steps: OneClickSteps = { run: Object.fromEntries(ONECLICK_STEPS.map((id) => [id, async () => ({ detail: `${id} done.` })])) as OneClickSteps['run'], cancel: async () => undefined };
    f.h.ctx.localOneClick = new OneClick({ dataDir: f.h.config.dataDir, steps, deps: () => ({ ...oneClickDeps(f.h.ctx), hardware: () => NV16, catalog: () => localCatalog(f.h.ctx).report(NV16), drive: async () => DRIVE }) });
    cleanup.push(() => f.h.ctx.localOneClick?.shutdown());
    let status: Record<string, any> | undefined, asked: Record<string, any> | undefined;
    f.brain.turns.push(async (t) => { status = await t.tool('local_models_status', {}); asked = await t.tool('local_models_setup', {}); });
    await f.speak('set up the best local model for this PC');
    expect(status).toMatchObject({ status: 'answer', data: { cards: [{ name: 'NVIDIA GeForce RTX 4080 SUPER', memory: '16.0 GiB' }], one_press: { state: 'offer' }, under_way: [] } });
    expect(status!.say).toMatch(/No model server is running\..* The one-press setup would set up .+ at a [\d,]+-token window.*, [\d.]+ gigabytes to download\./);
    expect(JSON.stringify(status).length).toBeLessThan(2_500);
    const plan = status!.data.one_press;
    expect(asked).toMatchObject({ status: 'needs-confirmation' });
    expect(asked!.say).toContain(`Set up ${plan.name} at a ${plan.window.toLocaleString('en-US')}-token window`);
    expect(asked!.say).toMatch(/gigabytes to download into the models folder on drive [A-Z].*, then start it as a Local endpoint\? Say yes/);
    expect(f.h.ctx.localOneClick.view()).toBeNull();
    f.brain.turns.push(async (t) => { expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'done', say: expect.stringMatching(/^Setting up .+: it downloads, installs and starts by itself\. The app will say when it is ready\.$/) }); });
    await f.speak('yes');
    expect(await f.heard(/is set up and running/)).toBe(`${plan.name} is set up and running at a ${plan.window.toLocaleString('en-US')}-token window, listed as a Local endpoint.`);
    // a server that is not one is refused in one sentence, before anything is asked
    f.brain.turns.push(async (t) => { expect(await t.tool('local_models_start', { server: 'abcdef12' })).toMatchObject({ status: 'refused', say: 'There is no model server with that id: local_models_status lists them.' }); });
    await f.speak('start the abc server');
    expect(f.call.view(PC).pending).toEqual([]);
  }, 60_000);
});

describe('"make me a cinematic image", by voice', () => {
  it('starting ComfyUI is asked first; on the yes the picture is made and the call says it is ready; with ComfyUI running the next is made at once', async () => {
    const f = await fixture();
    let models: Record<string, any> | undefined, asked: Record<string, any> | undefined;
    f.brain.turns.push(async (t) => {
      models = await t.tool('media_models', {});
      asked = await t.tool('media_create', { recipe: 'z-image-turbo', prompt: 'A cinematic lighthouse at dusk, wide shot.', shape: 'wide', size: 'draft' });
    });
    await f.speak('make me a cinematic image of a lighthouse at dusk');
    expect(models).toMatchObject({ status: 'answer', data: { comfyui: 'stopped', recipes: [{ id: 'minimax-h3-t2v', makes: 'video' }, { id: 'z-image-turbo', makes: 'picture', fields: { shape: expect.stringContaining('wide'), size: expect.stringContaining('draft') } }, ...RECIPES.slice(2).map((r) => ({ id: r.id, makes: 'video' }))] } });
    expect(models!.say).toMatch(/not running; making something starts it first\. MiniMax H3 makes videos; Z-Image Turbo makes pictures; Wan 2\.2 5B makes videos; LTX-2\.3 makes videos; Kandinsky 6\.0 Lite makes videos; LTX-2\.5 makes videos; FastH3 makes videos\.$/);
    expect(asked).toMatchObject({ status: 'needs-confirmation', say: expect.stringMatching(/^Start ComfyUI(?: \(.+\))?, which loads Z-Image Turbo onto the graphics card, and make a picture with Z-Image Turbo of "A cinematic lighthouse at dusk, wide shot\."\? Say yes/) });
    expect(f.h.ctx.localMedia!.studio.report().comfy.state).toBe('stopped');
    f.brain.turns.push(async (t) => {
      const yes = await t.tool('confirm_pending', {});
      expect(yes).toMatchObject({ status: 'done', say: expect.stringMatching(/^Started a picture with Z-Image Turbo of ".+"\. ComfyUI starts first, which takes a minute or more\. A picture took .+ The app will say when it is ready\.$/) });
    });
    await f.speak('yes, do it');
    expect(await f.heard(/^The picture is ready/)).toMatch(/^The picture is ready: Z-Image Turbo made it in \d+ seconds\. It's in Creative Studio's gallery\.$/);
    // ComfyUI runs now: the next picture is made at once, like an agent's, and media_result reads it without waiting
    let made: Record<string, any> | undefined, now: Record<string, any> | undefined;
    f.brain.turns.push(async (t) => {
      made = await t.tool('media_create', { recipe: 'z-image-turbo', prompt: 'A red fox in fresh snow.' });
      now = await t.tool('media_result', { run_id: made.data.run_id });
    });
    await f.speak('now one of a red fox in the snow');
    expect(made).toMatchObject({ status: 'done', data: { run_id: expect.stringMatching(/^[a-f0-9]{8}$/) } });
    expect(made!.say).not.toMatch(/ComfyUI starts first/);
    expect(f.call.view(PC).pending).toEqual([]);
    expect(now).toMatchObject({ status: 'answer', data: { run_id: made!.data.run_id } });
    await f.heard(/^The picture is ready.*/);
    await waitFor(() => (f.output.said.filter((s) => /^The picture is ready/.test(s)).length === 2 ? true : undefined), 30_000);
    // read once done: its file, with its path, and the gallery has it
    f.brain.turns.push(async (t) => { now = await t.tool('media_result', { run_id: made!.data.run_id }); });
    await f.speak('show me what it made');
    expect(now).toMatchObject({ status: 'answer', say: expect.stringMatching(/^The picture is ready, made in \d+ seconds\. It's in Creative Studio's gallery\.$/), data: { state: 'done', files: [{ kind: 'image', filename: expect.stringMatching(/\.png$/), path: expect.stringContaining(path.join('ComfyUI', 'output')) }] } });
    expect(f.h.ctx.localMedia!.studio.report().results.map((x) => x.id)).toContain(made!.data.run_id);
  }, 120_000);

  it('the owner\'s own workflow ("Yours") by voice, through the Studio\'s own listing: listed after the shipped recipes, made with no description (its own text) and only the setting asked for; a shipped recipe still needs one', async () => {
    const f = await fixture();
    const media = f.h.ctx.localMedia!;
    const id = ownRecipeId(media.generate.addWorkflow({ name: 'Fox portrait', workflow: JSON.stringify(OWN) }).id);
    let models: Record<string, any> | undefined, asked: Record<string, any> | undefined;
    f.brain.turns.push(async (t) => {
      models = await t.tool('media_models', {});
      // refused before anything is asked: a shipped recipe with no description, a field the own workflow has no setting for
      expect(await t.tool('media_create', { recipe: 'z-image-turbo' })).toMatchObject({ status: 'refused', say: 'Describe what you want first. Nothing was started.' });
      expect(await t.tool('media_create', { recipe: id, seconds: 5 })).toMatchObject({ status: 'refused', say: expect.stringMatching(/^Fox portrait has no seconds setting: media_models lists its settings/) });
      asked = await t.tool('media_create', { recipe: id, settings: { '3:steps': 8 } });
    });
    await f.speak('make one with my fox portrait workflow, eight steps');
    expect(models!.data.recipes.map((r: { id: string }) => r.id)).toEqual(media.studio.recipes().map((r) => r.id));
    expect(models!.data.recipes.at(-1)).toMatchObject({ id, model: 'Fox portrait', makes: 'picture', own_workflow: true, fields: { prompt: expect.stringContaining('a lighthouse at dusk'), seed: expect.stringContaining('whole number'), '3:steps': 'Steps: a whole number (default 20, in settings)' } });
    expect(models!.say).toMatch(/Your own workflow Fox portrait makes pictures\.$/);
    expect(asked).toMatchObject({ status: 'needs-confirmation', say: expect.stringMatching(/, which loads Fox portrait onto the graphics card, and make a picture with Fox portrait of "a lighthouse at dusk, oil painting"\? Say yes/) });
    f.brain.turns.push(async (t) => { expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'done' }); });
    await f.speak('yes');
    expect(await f.heard(/^The picture is ready/)).toMatch(/^The picture is ready: Fox portrait made it in \d+ seconds\./);
    // the graph the stand-in ComfyUI received: only the steps changed (and a new seed), every other value as the workflow has it
    const port = media.studio.report().comfy.port!;
    const sent = ((await (await fetch(`http://127.0.0.1:${port}/standin/calls`)).json()) as { prompts: Array<{ prompt: ApiGraph }> }).prompts.at(-1)!.prompt;
    expect({ ...sent['3']!.inputs, seed: 0 }).toEqual({ ...OWN['3']!.inputs, seed: 0, steps: 8 });
    expect([sent['6'], sent['7'], sent['9']]).toEqual([OWN['6'], OWN['7'], OWN['9']]);
  }, 120_000);

  it('with no ComfyUI added, it says so and asks nothing; a recipe setting it does not have is refused in the agents\' words', async () => {
    const f = await fixture({ install: false });
    f.brain.turns.push(async (t) => {
      expect(await t.tool('media_create', { recipe: 'z-image-turbo', prompt: 'x' })).toMatchObject({ status: 'refused', say: expect.stringMatching(/ComfyUI/) });
      expect(await t.tool('media_create', { recipe: 'z-image-turbo', prompt: 'x', seconds: 5 })).toMatchObject({ status: 'refused', say: 'Z-Image Turbo has no Length setting. Nothing was started.' });
    });
    await f.speak('make a picture');
    expect(f.call.view(PC).pending).toEqual([]);
  }, 60_000);
});

describe('"download what Z-Image needs", by voice (2026-11-23)', () => {
  it('Creative Studio\'s Download the missing files is asked first with its size and folder, runs on the yes, and the call says when the files are in', async () => {
    const commit = 'b'.repeat(40), repo = 'test-org/tiny-image', bodies = [Buffer.alloc(40_000, 1), Buffer.alloc(30_000, 2), Buffer.alloc(20_000, 3)];
    const { Z_IMAGE_TURBO: Z } = await import('../../shared/local-media-recipe-zimage.js');
    const tiny = { ...Z, model: 'Tiny Image', files: Z.files.map((f, i) => ({ ...f, name: `tiny_${i}.safetensors`, bytes: bodies[i]!.length, sha256: sha(bodies[i]!), source: { repo, commit, path: `split/${f.folder}/tiny_${i}.safetensors` } })) };
    const server = http.createServer((req, res) => {
      const p = decodeURIComponent((req.url ?? '/').split('?')[0]!);
      if (p === `/api/models/${repo}/revision/${commit}`) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ sha: commit, gated: false, siblings: tiny.files.map((f, i) => ({ rfilename: f.source.path, size: bodies[i]!.length, lfs: { sha256: sha(bodies[i]!), size: bodies[i]!.length } })) }));
      const i = tiny.files.findIndex((f) => p === `/${repo}/resolve/${commit}/${f.source.path}`);
      if (i >= 0) return void res.writeHead(302, { location: `/storage/${i}`, 'x-linked-etag': `"${sha(bodies[i]!)}"` }).end();
      const s = /^\/storage\/(\d)$/.exec(p);
      if (s) return void res.writeHead(200, { 'content-length': String(bodies[Number(s[1])]!.length) }).end(bodies[Number(s[1])]);
      res.writeHead(404).end();
    });
    const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as net.AddressInfo).port)));
    cleanup.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
    const f = await fixture({ media: { fetch: { hubBase: `http://127.0.0.1:${port}`, hosts: ['127.0.0.1'], drive: async () => DRIVE } } });
    const media = f.h.ctx.localMedia!;
    media.studio.recipes = () => [tiny];
    const models = path.join(media.report().installs[0]!.install.root, 'ComfyUI', 'models');
    for (const d of ['vae', 'text_encoders', 'diffusion_models']) fs.mkdirSync(path.join(models, d), { recursive: true });
    let asked: Record<string, any> | undefined;
    f.brain.turns.push(async (t) => { asked = await t.tool('media_download', { recipe: Z.id }); });
    await f.speak('download what Z-Image needs');
    expect(asked).toMatchObject({ status: 'needs-confirmation', say: expect.stringMatching(/^Download 3 of Tiny Image's files, 90 kilobytes, from Hugging Face into the diffusion_models folder on drive [A-Za-z]\? Say yes/) });
    expect(media.fetcher.view()).toBeNull();
    f.brain.turns.push(async (t) => { expect(await t.tool('confirm_pending', {})).toMatchObject({ status: 'done', say: 'Downloading Tiny Image\'s files, 90 kilobytes. The app will say when they are in.' }); });
    await f.speak('yes');
    expect(await f.heard(/files are in/)).toBe('Tiny Image\'s files are in, each checked: Tiny Image is ready to use in Creative Studio.');
    for (const [i, x] of tiny.files.entries()) expect(fs.readFileSync(path.join(models, x.folder, x.name)).equals(bodies[i]!)).toBe(true);
    // nothing left to download: refused in a sentence, nothing asked
    f.brain.turns.push(async (t) => { expect(await t.tool('media_download', { recipe: Z.id })).toMatchObject({ status: 'refused', say: expect.stringMatching(/^None of Tiny Image's files is known to be missing now/) }); });
    await f.speak('download them again');
    expect(f.call.view(PC).pending).toEqual([]);
  }, 60_000);
});