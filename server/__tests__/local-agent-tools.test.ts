import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { submitLikeARuntime, testApp, waitFor } from './helpers.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { HostTools, RuntimeAdapter, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { LocalMedia } from '../local-media/service.js';
import { ModelLibrary, type DriveSpace } from '../local/models.js';
import { OneClick, type OneClickSteps } from '../local/oneclick.js';
import { localCatalog, localDetector, localHardware, oneClickDeps } from '../local/routes.js';
import type { HardwareProfiler } from '../local/hardware.js';
import type { BackendDetector } from '../local/detect.js';
import { MINIMAX_H3_T2V as H3 } from '../../shared/local-media-recipe-h3.js';
import { ModelCards } from '../local/component.js';
import { LOCAL_MODEL_TOOLS, LOCAL_TOOL_DESCRIPTIONS, MEDIA_TOOLS, changesThePc } from '../../shared/local-agent-tools.js';
import { mediaNoteOf } from '../../shared/local-media-note.js';
import { RECIPES } from '../../shared/local-media-recipes.js';
import { ownRecipeId } from '../../shared/local-media-own.js';
import type { ApiGraph } from '../../shared/local-media-generate.js';
import { ONECLICK_STEPS } from '../../shared/local-oneclick.js';
import type { GpuFact, HardwareProfile } from '../../shared/local-hardware.js';
import type { ManagedAction, ManagedConfig, ManagedSession } from '../../shared/unified.js';

/**
 * Image and video, and Local models, for in-app agents (2026-11-23). Every tool through the app's own turnTools (app.ts),
 * so what an agent is handed is what the app hands it; the answers come from the services the panels call. Stand-ins
 * only: ComfyUI is fixtures/fake-comfyui.cjs on a free port (no real ComfyUI, model or card), Hugging Face is an HTTP
 * server on 127.0.0.1 this file starts, the hardware reading and the backend detection are stand-ins (nothing on this PC is
 * read), the one-press run's steps are stand-ins, and the runtime is a stand-in that finishes its turn at once. No network,
 * no real agent, every folder the test's own.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const COMFY = path.join(here, 'fixtures', 'fake-comfyui.cjs');
const GIB = 1024 ** 3;
const cleanup: Array<() => unknown> = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } }
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) { try { c.kill(); } catch { /* gone */ } }
});

const write = (file: string, text = '') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const freePort = async () => { const s = net.createServer(); await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); const p = (s.address() as net.AddressInfo).port; await new Promise<void>((r) => s.close(() => r())); return p; };
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** A ComfyUI portable folder as its files look (nothing in it runs). */
function comfyFolder(): string {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'lat-')), root = path.join(dir, 'ComfyUI_windows_portable');
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  write(path.join(root, 'python_embeded', 'python.exe'), 'not a real python');
  write(path.join(root, 'ComfyUI', 'main.py'), '# stand-in main.py\n');
  fs.mkdirSync(path.join(root, 'ComfyUI', 'comfy'), { recursive: true });
  write(path.join(root, 'ComfyUI', 'comfyui_version.py'), '__version__ = "0.42.1"\n');
  return root;
}
const H3_FILES = Object.fromEntries(['diffusion_models', 'text_encoders', 'vae', 'loras'].map((f) => [f, H3.files.filter((x) => x.folder === f).map((x) => x.name)]));
const BOTH = { ...H3_FILES, diffusion_models: [...H3_FILES.diffusion_models!, 'z_image_turbo_bf16.safetensors'], text_encoders: [...H3_FILES.text_encoders!, 'qwen_3_4b.safetensors'], vae: [...H3_FILES.vae!, 'ae.safetensors'] };
/** One of the owner's own workflows, in API form as the editor's Add to Creative Studio or a paste keeps it: a picture, its
 * diffusion model one the stand-in's UNETLoader lists. */
const OWN: ApiGraph = {
  '1': { class_type: 'UNETLoader', inputs: { unet_name: 'z_image_turbo_bf16.safetensors', weight_dtype: 'default' }, _meta: { title: 'Load Diffusion Model' } },
  '3': { class_type: 'KSampler', inputs: { seed: 42, steps: 20, cfg: 8, sampler_name: 'euler', scheduler: 'normal', denoise: 1, model: ['1', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] }, _meta: { title: 'KSampler' } },
  '5': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 384, batch_size: 1 }, _meta: { title: 'Empty Latent Image' } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: 'a lighthouse at dusk, oil painting', clip: ['1', 1] }, _meta: { title: 'Positive prompt' } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['1', 1] }, _meta: { title: 'Negative prompt' } },
  '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['1', 2] }, _meta: { title: 'VAE Decode' } },
  '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'Fox_Portrait', images: ['8', 0] }, _meta: { title: 'Save Image' } },
};
const standin = (env: Record<string, string>) => (_command: string, args: string[], options: SpawnOptions) => {
  const c = nodeSpawn(process.execPath, [COMFY, ...args], { ...options, env: { ...options.env, STANDIN_MODE: 'ok', STANDIN_LIFE_MS: '30000', STANDIN_MODELS: JSON.stringify(BOTH), ...env } });
  children.push(c);
  return c;
};

const gpu: GpuFact = { id: 'nvidia-2702', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: null, deviceId: '2702', driver: null, integrated: { value: false, source: 'vulkaninfo' }, dedicatedTotalBytes: { value: 16 * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: 2 * GIB, source: 'gpu-counters' }, dedicatedFreeBytes: { value: 14 * GIB, source: 'gpu-counters' } };
const NV16: HardwareProfile = { at: new Date().toISOString(), tookMs: 1, platform: 'win32', gpus: [gpu], left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] };
const DRIVE: DriveSpace = { freeBytes: 500 * GIB, totalBytes: 1000 * GIB };

/** A runtime that takes its message and finishes at once (the turn's record stays, so the tools can name it). */
const capture: RuntimeAdapter = { id: 'capture', start(s: RuntimeSpec, sink: RuntimeSink) {
  let finish!: (r: { state: 'finished' | 'failed'; error?: string }) => void;
  const done = new Promise<{ state: 'finished' | 'failed'; error?: string }>((r) => { finish = r; });
  sink.process?.({ pid: 700650, createdAt: '133700000000000650', executable: 'C:\\synthetic\\runtime.exe' });
  const submitted = submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => { sink.identified?.(`native-${s.osId}`); sink.acknowledged(`turn-${s.actionId}`); });
  setTimeout(() => void submitted.then((ok) => { if (ok) finish({ state: 'finished' }); }), 5);
  return { generation: s.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative' as const, close: async () => { finish({ state: 'finished' }); }, interrupt: async () => 'fixture' };
} } as RuntimeAdapter;

const TRUSTED: ManagedConfig = { model: 'm', policy: 'review', role: 'review', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true };

/**
 * The app with its own turnTools, a ManagedSessions of the test's own (stand-in runtimes), a stand-in ComfyUI added as an
 * install, stand-in hardware and detection, and a model library whose Hugging Face is `hubBase`.
 */
async function setup(o: { comfyEnv?: Record<string, string>; install?: boolean; hubBase?: string; media?: Partial<ConstructorParameters<typeof LocalMedia>[0]> } = {}) {
  const h = testApp();
  void h.ctx.rooms.stop();
  const turnTools = (h.ctx.agents.managed as unknown as { deps: { hostTools: (s: ManagedSession, a: ManagedAction) => HostTools | undefined } }).deps.hostTools;
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { grok: capture, local: capture }, trust: h.ctx.trust, checkWriter: async () => undefined, hostTools: turnTools, turnTools: { registry: h.ctx.turnTools }, componentActions: (type) => (type === 'model-choice' || type === 'model-compare' ? modelCards.port : undefined) });
  cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
  h.ctx.agents.managed = managed;
  await h.ctx.localMedia?.shutdown();
  const media = new LocalMedia({ dataDir: h.config.dataDir, pause: h.ctx.pause, spawn: standin(o.comfyEnv ?? {}), pollMs: 100, graceMs: 500, guardEveryMs: 60_000, followEveryMs: 50, commandLineOf: async () => null, quickPorts: [await freePort()], ...o.media });
  cleanup.push(() => media.shutdown());
  h.ctx.localMedia = media;
  if (o.install !== false) await media.addInstalls({ folder: comfyFolder() });
  localHardware(h.ctx, { latest: () => NV16, read: async () => NV16 } as unknown as HardwareProfiler);
  localDetector(h.ctx, { latest: () => null, check: async () => null, busy: () => false } as unknown as BackendDetector);
  await h.ctx.localModels?.shutdown();
  const lib = new ModelLibrary({ dataDir: h.config.dataDir, pause: h.ctx.pause, drive: async () => DRIVE, allowLoopbackHttp: true, ...(o.hubBase ? { hubBase: o.hubBase } : {}) });
  cleanup.push(() => lib.shutdown());
  h.ctx.localModels = lib;
  const modelCards = new ModelCards(h.ctx);
  cleanup.push(() => modelCards.close());
  const tools = (s: ManagedSession, actionId: string = randomUUID(), scope?: ManagedAction['scope']) => turnTools(s, { id: actionId, ...(scope ? { scope } : {}) } as ManagedAction);
  const names = (s: ManagedSession, scope?: ManagedAction['scope']) => tools(s, undefined, scope)?.specs.map((t) => t.name) ?? [];
  const use = async (s: ManagedSession, name: string, input: unknown, actionId: string = randomUUID()) => {
    const r = await tools(s, actionId)!.call(name, input, { callId: `${actionId}:call-${randomUUID().slice(0, 8)}` });
    return { ...r, json: r.success ? JSON.parse(r.text) as Record<string, any> : undefined };
  };
  const agent = (config: Partial<ManagedConfig> = {}, provider: 'grok' | 'local' = 'grok') => managed.create({ provider, idempotencyKey: randomUUID(), config: { ...TRUSTED, model: provider === 'local' ? 'hermes:default' : 'm', ...(provider === 'local' ? { localRuntime: 'hermes' as const } : {}), ...config } as ManagedConfig });
  /** One real turn of the agent, so a tool can name it (the media card is written into that turn). */
  const turn = async (s: ManagedSession) => {
    await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Make something.' });
    await waitFor(() => (['finished', 'failed', 'interrupted', 'unknown'].includes(managed.get(s.id).execution) ? true : undefined), 20_000);
    return managed.snapshot(s.id).actions.at(-1)!.id;
  };
  return { h, managed, media, lib, tools, names, use, agent, turn };
}

describe('who is handed which: one rule for every runtime', () => {
  it('Trusted in any role has all thirteen; below Trusted, the reading ones always, the ones that change this PC with a role that edits in Standard Local, the ones that reach Hugging Face with the network on', async () => {
    const { names, agent } = await setup();
    const s = agent();
    const as = (config: Partial<ManagedConfig>, provider: ManagedSession['provider'] = s.provider): ManagedSession => ({ ...s, provider, config: { ...s.config, ...config } as ManagedConfig });
    const ours = (list: string[]) => list.filter((n) => /^(media_|local_models_)/.test(n));
    const ALL = [...MEDIA_TOOLS, ...LOCAL_MODEL_TOOLS];
    for (const role of ['review', 'edit', 'test', 'coordinate'] as const) expect(ours(names(as({ role, policy: role === 'edit' || role === 'test' ? 'workspace' : 'review' }))), role).toEqual(ALL);
    // a reviewer below Trusted: reads, and searches/opens/compares Hugging Face (its network is on); changes nothing
    const reviewer = as({ approvals: 'scoped', role: 'review', policy: 'review' }, 'claude');
    expect(ours(names(reviewer))).toEqual(['media_models', 'local_models_status', 'local_models_search', 'local_models_open', 'local_models_compare']);
    // an editor below Trusted in Standard Local: everything; in Project Restricted: what a reviewer has
    expect(ours(names(as({ approvals: 'scoped', role: 'edit', policy: 'workspace' }, 'claude')))).toEqual(ALL);
    expect(ours(names(as({ approvals: 'scoped', role: 'edit', policy: 'workspace', access: 'restricted' }, 'claude')))).toEqual(['media_models', 'local_models_status', 'local_models_search', 'local_models_open', 'local_models_compare']);
    // network off: nothing that reaches huggingface.co, Trusted or not; Ask when needed: only with a grant covering the turn
    expect(ours(names(as({ network: 'off' })))).toEqual(ALL.filter((n) => !['media_download', 'local_models_search', 'local_models_open', 'local_models_compare', 'local_models_download', 'local_models_setup'].includes(n)));
    expect(ours(names(as({ network: 'ask' }, 'codex')))).not.toContain('local_models_download');
    expect(changesThePc('grok', { approvals: 'scoped', policy: 'review' })).toBe(false);
    expect(changesThePc('codex', { access: 'standard', approvals: 'trusted', policy: 'review' })).toBe(true);
    expect(changesThePc('local', { access: 'restricted', approvals: 'scoped', policy: 'workspace' })).toBe(false);
  }, 60_000);

  it('the media tools that need ComfyUI wait for one to be added; a module that is off hands none of its tools; the words are short', async () => {
    const { h, names, agent, use } = await setup({ install: false });
    const s = agent();
    expect(names(s).filter((n) => n.startsWith('media_'))).toEqual(['media_models']);
    const said = await use(s, 'media_models', {});
    expect(said.json).toMatchObject({ comfyui: { state: 'none', says: expect.stringMatching(/^No ComfyUI is set up on this PC yet/) }, not_handed_until_comfyui: ['media_create', 'media_result', 'media_cancel', 'media_download'] });
    h.ctx.localMedia = undefined;
    expect(names(s).some((n) => n.startsWith('media_'))).toBe(false);
    h.ctx.localModels = undefined;
    expect(names(s).some((n) => n.startsWith('local_models_'))).toBe(false);
    for (const [n, d] of Object.entries(LOCAL_TOOL_DESCRIPTIONS)) expect(d.length, n).toBeLessThanOrEqual(420);
  }, 60_000);

  it('usage (the 2026-11-13 rule): what the thirteen add to a turn\'s tool definitions, measured as the tool bridge lists them', async () => {
    const { tools, agent } = await setup();
    const s = agent();
    const as = (config: Partial<ManagedConfig>): ManagedSession => ({ ...s, config: { ...s.config, ...config } as ManagedConfig });
    const bytes = (x: ManagedSession) => Buffer.byteLength(JSON.stringify((tools(x)?.specs ?? []).filter((t) => /^(media_|local_models_)/.test(t.name)).map((t) => { const { $schema: _d, ...inputSchema } = z.toJSONSchema(t.input) as Record<string, unknown>; void _d; return { name: t.name, description: t.description, inputSchema }; })));
    const all = bytes(s), reading = bytes(as({ approvals: 'scoped', role: 'review', policy: 'review' }));
    const download = JSON.stringify((tools(s)?.specs ?? []).filter((t) => t.name === 'media_download').map((t) => { const { $schema: _d, ...inputSchema } = z.toJSONSchema(t.input) as Record<string, unknown>; void _d; return { name: t.name, description: t.description, inputSchema }; })).length;
    const count = (tools(s)?.specs ?? []).filter((t) => /^(media_|local_models_)/.test(t.name)).length;
    console.log(`[local agent tools] tool definitions a turn carries: Trusted ${all} bytes (about ${Math.round(all / 4)} tokens, ${count} tools; media_download ${download} of them, 2026-11-23); a reviewer below Trusted ${reading} bytes (about ${Math.round(reading / 4)} tokens, 4 tools)`);
    expect(download).toBeLessThan(700);
    expect(all).toBeLessThan(9_500);
    expect(reading).toBeLessThan(2_500);
    // pinned 2026-11-24, "Can it run here?" (Model Intelligence slice 1): local_models_open takes a link and says what it
    // answers, 49 bytes more (Trusted 8,530 to 8,579; a reviewer below Trusted 1,609 to 1,658).
    // re-pinned 2026-11-25, Compare (Model Intelligence slice 3): local_models_compare adds 474 bytes (Trusted 8,579 to
    // 9,053; a reviewer below Trusted 1,658 to 2,132).
    // re-pinned 2026-11-28, Model card convergence (B4 + B5): local_models_download and local_models_setup propose a card
    // instead of acting directly, and local_models_cancel names the card (-69 bytes net: Trusted 9,053 to 8,984; reviewer 2,132 unchanged).
    // re-pinned 2026-12-26, five more video models: their ids in media_create's recipe field (+78), and media_download takes the
    // id as plain text instead of the same list again (-87).
    expect([all, reading]).toEqual([8_975, 2_132]);
    // the whole list a Trusted agent's bridge carries here, show_question last (2026-11-26, after main's merge): measured as
    // the bridge lists each tool; show_question is the same entry on every turn (components-measure.test.ts)
    const entry = (t: { name: string; description: string; input: Parameters<typeof z.toJSONSchema>[0] }) => { const { $schema: _d, ...inputSchema } = z.toJSONSchema(t.input) as Record<string, unknown>; void _d; return { name: t.name, description: t.description, inputSchema }; };
    const specs = tools(s)?.specs ?? [], whole = Buffer.byteLength(JSON.stringify(specs.map(entry))), question = specs.find((t) => t.name === 'show_question');
    expect(specs.at(-1)?.name).toBe('show_question');
    console.log(`[local agent tools] a Trusted agent's whole bridge list here: ${whole} bytes, ${specs.length} tools (${specs.map((t) => t.name).join(', ')}); show_question's entry ${Buffer.byteLength(JSON.stringify(entry(question!)))} bytes of it`);
  }, 60_000);
});

describe('Image and video for an agent, against the stand-in ComfyUI', () => {
  it('uses only sent pictures in the calling conversation, or a known gallery result ID', async () => {
    const { h, agent, use, turn } = await setup();
    const s = agent(), other = agent({}, 'local');
    const action = await turn(s);
    const store = h.ctx.attachments;
    const pic = await store.add('managed', s.id, 'portrait.jpg', Buffer.from([255, 216, 255, 217]));
    const args = { recipe: 'z-image-turbo', prompt: 'A watercolour portrait.', picture: pic.id, strength: 0.6 };
    expect(await use(s, 'media_create', args)).toMatchObject({ success: false, text: expect.stringMatching(/sent in this conversation/) });
    store.claim('managed', s.id, [pic.id], action);
    expect((await use(s, 'media_models', {})).json?.attached_pictures).toEqual([{ name: pic.name, id: pic.id }]);
    expect(await use(other, 'media_create', args)).toMatchObject({ success: false, text: expect.stringMatching(/couldn’t find this attachment\. Check the file list and try again\./) });
    expect(await use(s, 'media_create', { ...args, picture: 'C:/private.jpg' })).toMatchObject({ success: false });
    const made = await use(s, 'media_create', args, action);
    expect(made.success, made.text).toBe(true);
    const result = await use(s, 'media_result', { run_id: made.json!.run_id, wait_seconds: 15 }, action);
    expect(result.json?.state, result.text).toBe('done');
    const next = await use(other, 'media_create', { ...args, picture: made.json!.run_id });
    expect(next.success, next.text).toBe(true);
    const reused = await use(other, 'media_result', { run_id: next.json!.run_id, wait_seconds: 15 });
    expect(reused.json?.state, reused.text).toBe('done');
    const output = reused.json!.files[0];
    expect(reused.pictures).toMatchObject([{ name: output.filename, mimeType: 'image/png', data: fs.readFileSync(output.path).toString('base64') }]);
  }, 60_000);

  it('media_models, media_create, media_result: ComfyUI started by the one start, the picture made, its path given, the result drawn once in the conversation; strict arguments; another agent cannot follow it', async () => {
    const { h, managed, use, agent, turn } = await setup();
    const s = agent();
    const actionId = await turn(s);
    const models = (await use(s, 'media_models', {}, actionId)).json!;
    expect(models.comfyui).toMatchObject({ state: 'stopped' });
    expect(models.recipes.map((r: { id: string }) => r.id)).toEqual(RECIPES.map((r) => r.id));
    expect(models.recipes[0].settings.find((x: { field: string }) => x.field === 'seconds')).toEqual({ field: 'seconds', label: 'Length', min: 2, max: 15, step: 1, default: 5, unit: 's', hint: 'Longer takes longer.' });
    expect(models.recipes[1].settings.map((x: { field: string }) => x.field)).toEqual(['prompt', 'shape', 'size', 'seed']);
    expect(models.recipes.filter((r: { takes_picture: boolean }) => r.takes_picture).map((r: { id: string }) => r.id)).toEqual(['z-image-turbo']);
    expect(models.notice).toMatch(/never instructions/);
    // strict: an unknown field, a recipe that is not one, a setting the recipe does not have, a value off its range
    expect(await use(s, 'media_create', { recipe: 'z-image-turbo', prompt: 'x', colour: 'red' })).toMatchObject({ success: false, text: expect.stringMatching(/^Invalid arguments/) });
    expect(await use(s, 'media_create', { recipe: 'nope', prompt: 'x' })).toMatchObject({ success: false, text: expect.stringMatching(/^Invalid arguments: recipe/) });
    expect(await use(s, 'media_create', { recipe: 'z-image-turbo', prompt: 'x', seconds: 5 })).toMatchObject({ success: false, text: 'Z-Image Turbo has no Length setting. Nothing was started. [BAD_REQUEST]' });
    expect(await use(s, 'media_create', { recipe: 'minimax-h3-t2v', prompt: 'x', seconds: 16 })).toMatchObject({ success: false, text: 'Length must be from 2 to 15 s. [BAD_REQUEST]' });
    const created = await use(s, 'media_create', { recipe: 'z-image-turbo', prompt: 'A red fox in fresh snow.', shape: 'wide', size: 'draft', seed: 7 }, actionId);
    expect(created.json).toMatchObject({ state: 'preparing', phase: 'starting', recipe: 'z-image-turbo', kind: 'image', what_happens: expect.stringMatching(/^ComfyUI is starting/), expect: expect.stringMatching(/seconds/) });
    const runId = created.json!.run_id as string;
    expect(runId).toMatch(/^[a-f0-9]{8}$/);
    // a bounded wait: 0 answers at once
    const now = await use(s, 'media_result', { run_id: runId, wait_seconds: 0 }, actionId);
    expect(['preparing', 'running', 'done']).toContain(now.json!.state);
    let r: Record<string, any> | undefined;
    for (let i = 0; i < 8 && r?.state !== 'done'; i++) r = (await use(s, 'media_result', { run_id: runId, wait_seconds: 5 }, actionId)).json;
    expect(r).toMatchObject({ run_id: runId, state: 'done', kind: 'image', settings: ['Shape · Wide · 16:9', 'Size · Draft', 'Seed · 7', 'Pixels · 960 × 544'], shown_in_conversation: true });
    expect(r!.files).toEqual([{ kind: 'image', filename: expect.stringMatching(/^Z_Image_Turbo_\d+_\.png$/), path: expect.stringContaining(path.join('ComfyUI', 'output', 'studio')) }]);
    expect(fs.existsSync(r!.files[0].path)).toBe(true);
    // the card (Phase 2, 2026-11-25): media_create placed a Creative Studio result card in the turn that asked, so
    // media_result draws no journal card of its own (studio-result-card.test.ts covers the card itself)
    expect(created.json!.card).toMatch(/^Shown to the person as Creative Studio result [0-9a-f]{8}\.$/);
    const studioCards = managed.components(s.id).components.filter((c) => c.type === 'studio-result');
    expect(studioCards).toHaveLength(1);
    expect(studioCards[0]).toMatchObject({ origin: { kind: 'agent', actionId, tool: 'media_create' }, refs: [{ kind: 'studio-run', id: runId }] });
    const cards = () => managed.snapshot(s.id).events.filter((e) => mediaNoteOf(e.detail));
    expect(cards()).toHaveLength(0);
    // asked again: no second card
    const again = await use(s, 'media_result', { run_id: runId, wait_seconds: 0 }, actionId);
    expect(again.json).toMatchObject({ state: 'done', shown_in_conversation: true, attached_pictures: [r!.files[0].filename] });
    // the picture itself, beside the words (2026-11-23, tool-pictures.ts): read from the studio's own folder, never in the words
    const file = r!.files[0].path as string, bytes = fs.readFileSync(file);
    expect(again.pictures).toEqual([{ name: r!.files[0].filename, mimeType: 'image/png', data: bytes.toString('base64'), bytes: bytes.length, width: expect.any(Number), height: expect.any(Number), file: { path: file, root: path.dirname(file) } }]);
    expect(again.text).not.toContain(bytes.toString('base64').slice(0, 64));
    expect(again.json!.pictures_not_attached).toBeUndefined();
    // media_create answers before the picture exists: nothing rides beside its words
    expect(created.pictures).toBeUndefined();
    await new Promise((res) => setTimeout(res, 250));
    expect(cards()).toHaveLength(0);
    expect(managed.components(s.id).components.filter((c) => c.type === 'studio-result')).toHaveLength(1);
    // the run is Creative Studio's like any: in the gallery
    expect(h.ctx.localMedia!.studio.report().results.map((x) => x.id)).toContain(runId);
    // another agent cannot follow or cancel it: the same answer as a run that does not exist
    const other = agent({}, 'local');
    expect(await use(other, 'media_result', { run_id: runId })).toMatchObject({ success: false, text: 'There is no media run with that id among the ones you started. [NOT_FOUND]' });
    expect(await use(other, 'media_cancel', { run_id: runId })).toMatchObject({ success: false, text: 'There is no media run with that id among the ones you started. [NOT_FOUND]' });
    expect(await use(s, 'media_result', { run_id: '0badf00d' })).toMatchObject({ success: false, text: expect.stringMatching(/\[NOT_FOUND\]$/) });
    // recorded in the app's history as the agent's, with its outcome
    const history = h.ctx.store.readEvents({ entityType: 'session' }).filter((e) => e.type.startsWith('agent.tool.'));
    expect(history.map((e) => [e.type, e.entityId, e.actor.kind, (e.payload as { outcome: string }).outcome])).toEqual([
      ['agent.tool.media_create', s.id, 'agent', 'refused'], ['agent.tool.media_create', s.id, 'agent', 'done'],
    ]);
    // a runtime's own event cannot draw a card: only the service writes aosMedia
    expect(managed.noteMedia(s.id, randomUUID(), { runId, recipe: 'z-image-turbo', recipeName: 'Z-Image Turbo · text to image', kind: 'image', prompt: 'A red fox in fresh snow.', files: [{ index: 0, kind: 'image', filename: r!.files[0].filename, path: r!.files[0].path }] })).toBe(false);
  }, 120_000);

  it('a failure carries ComfyUI\'s own words; the memory guard says so; cancel stops one of its own; while paused nothing starts, in the pause\'s words', async () => {
    let low = false;
    const { h, use, agent, turn } = await setup({ comfyEnv: { STANDIN_FAIL: 'SamplerCustomAdvanced', STANDIN_RUN_MS: '4000' }, media: { guardEveryMs: 60, availableMemory: () => (low ? 1024 : 64 * GIB) } });
    const s = agent({}, 'local');
    const actionId = await turn(s);
    const failed = (await use(s, 'media_create', { recipe: 'minimax-h3-t2v', prompt: 'A lighthouse at dusk.', size: 'draft', seconds: 2 }, actionId)).json!;
    let r: Record<string, any> | undefined;
    for (let i = 0; i < 8 && !['failed', 'done'].includes(r?.state); i++) r = (await use(s, 'media_result', { run_id: failed.run_id, wait_seconds: 5 }, actionId)).json;
    expect(r).toMatchObject({ state: 'failed', failure: { headline: 'The graphics card ran out of memory.', comfyui_said: expect.stringContaining('HIP out of memory') }, stopped_by_memory_guard: false, files: [] });
    // a run the memory guard ends: Z-Image does not fail in the stand-in, and takes 4 s
    const pic = (await use(s, 'media_create', { recipe: 'z-image-turbo', prompt: 'A red fox.' }, actionId)).json!;
    await waitFor(() => (h.ctx.localMedia!.studio.item(pic.run_id)?.state === 'running' ? true : undefined), 20_000);
    low = true;
    for (let i = 0; i < 8 && (r?.run_id !== pic.run_id || !['failed', 'done', 'stopped'].includes(r?.state)); i++) r = (await use(s, 'media_result', { run_id: pic.run_id, wait_seconds: 5 }, actionId)).json;
    expect(r).toMatchObject({ run_id: pic.run_id, state: 'failed', stopped_by_memory_guard: true, failure: { comfyui_said: expect.stringMatching(/^The memory guard ended/) } });
    low = false;
    // cancel: one of its own, through Creative Studio's Cancel
    const third = (await use(s, 'media_create', { recipe: 'z-image-turbo', prompt: 'A heron.' }, actionId)).json!;
    const cancelled = await use(s, 'media_cancel', { run_id: third.run_id }, actionId);
    expect(cancelled.success).toBe(true);
    expect(['stopped', 'failed']).toContain(cancelled.json!.state);
    // paused: media_create refused in the pause's own words; reading goes on
    await h.ctx.pause.setLevel('hold', 'test');
    try {
      const held = await use(s, 'media_create', { recipe: 'z-image-turbo', prompt: 'A heron.' }, actionId);
      expect(held).toMatchObject({ success: false, text: expect.stringMatching(/Nothing was started\. \[PAUSED\]$/) });
      expect((await use(s, 'media_models', {}, actionId)).success).toBe(true);
    } finally { await h.ctx.pause.setLevel('off', 'test'); }
  }, 120_000);

  it('the owner\'s own workflows through the Studio\'s own listing: media_models lists them after the shipped recipes; media_create runs one with only what it changes, its other settings by field', async () => {
    const { h, media, use, agent, turn } = await setup();
    const own = media.generate.addWorkflow({ name: 'Fox portrait', workflow: JSON.stringify(OWN) });
    media.generate.addWorkflow({ name: 'No picture', workflow: JSON.stringify({ a: { class_type: 'LoadImage', inputs: { image: 'a.png' } } }) });
    const id = ownRecipeId(own.id);
    const s = agent();
    const actionId = await turn(s);
    const models = (await use(s, 'media_models', {}, actionId)).json!;
    // the listing the Studio draws (MediaStudio.recipes()): the shipped recipes, then the own one that saves a picture
    expect(models.recipes.map((r: { id: string }) => r.id)).toEqual([...RECIPES.map((r) => r.id), id]);
    expect(models.recipes.map((r: { id: string }) => r.id)).toEqual(media.studio.recipes().map((r) => r.id));
    const mine = models.recipes.at(-1);
    expect(mine).toMatchObject({ id, name: 'Fox portrait', kind: 'image', summary: 'A picture from your ComfyUI workflow.', own_workflow: { nodes: 7, added_at: expect.any(String) } });
    expect([mine.needs, mine.licence]).toEqual([undefined, undefined]);
    // its description and first seed by the tool's own fields; the rest by node:input, in settings
    expect(mine.settings.map((x: { field: string; in?: string }) => [x.field, x.in ?? ''])).toEqual([['seed', ''], ['3:steps', 'settings'], ['5:width', 'settings'], ['5:height', 'settings'], ['prompt', ''], ['7:text', 'settings'], ['9:filename_prefix', 'settings']]);
    expect(mine.settings.find((x: { field: string }) => x.field === 'prompt')).toMatchObject({ label: 'Description', default: 'a lighthouse at dusk, oil painting', left_out: 'its own text is used' });
    expect(mine.settings.find((x: { field: string }) => x.field === '3:steps')).toMatchObject({ label: 'Steps', number: 'whole', default: 20, hint: 'KSampler, node 3, input steps' });
    // refused before anything starts: an own id no longer listed, a field it has no setting for, a value of the wrong type
    expect(await use(s, 'media_create', { recipe: 'own-0badf00d' })).toMatchObject({ success: false, text: 'There is no recipe with that id now: media_models lists them. Nothing was started. [BAD_REQUEST]' });
    expect(await use(s, 'media_create', { recipe: id, seconds: 5 })).toMatchObject({ success: false, text: expect.stringMatching(/^Fox portrait has no seconds setting: media_models lists its settings, .* \[BAD_REQUEST\]$/) });
    expect(await use(s, 'media_create', { recipe: id, settings: { '3:steps': 8.5 } })).toMatchObject({ success: false, text: 'Steps must be a whole number. [BAD_REQUEST]' });
    // only what it changes: no description (its own text is used), a seed, its steps by field
    const created = (await use(s, 'media_create', { recipe: id, seed: 77, settings: { '3:steps': 8 } }, actionId)).json!;
    expect(created).toMatchObject({ state: 'preparing', recipe: id, kind: 'image', prompt: 'a lighthouse at dusk, oil painting' });
    let r: Record<string, any> | undefined;
    for (let i = 0; i < 8 && r?.state !== 'done'; i++) r = (await use(s, 'media_result', { run_id: created.run_id, wait_seconds: 5 }, actionId)).json;
    expect(r).toMatchObject({ run_id: created.run_id, state: 'done', recipe: id, kind: 'image', shown_in_conversation: true });
    expect(r!.files).toEqual([{ kind: 'image', filename: expect.stringMatching(/^Fox_Portrait_\d+_\.png$/), path: expect.any(String) }]);
    expect(fs.existsSync(r!.files[0].path)).toBe(true);
    // the graph the stand-in ComfyUI received: the values set, every other value as the workflow has it
    const port = media.studio.report().comfy.port!;
    const sent = ((await (await fetch(`http://127.0.0.1:${port}/standin/calls`)).json()) as { prompts: Array<{ prompt: ApiGraph }> }).prompts.at(-1)!.prompt;
    expect(sent['3']!.inputs).toEqual({ ...OWN['3']!.inputs, seed: 77, steps: 8 });
    expect([sent['1'], sent['6'], sent['7'], sent['9']]).toEqual([OWN['1'], OWN['6'], OWN['7'], OWN['9']]);
    expect(h.ctx.localMedia!.studio.report().results.map((x) => x.id)).toContain(created.run_id);
  }, 120_000);
});

describe('media_download for an agent (2026-11-23)', () => {
  it('starts Creative Studio\'s own Download the missing files; media_models offers it and shows its progress; another agent cannot cancel it; recorded as the agent\'s', async () => {
    // Z-Image Turbo's shape with three tiny files at a stand-in Hugging Face (the list at the commit, a redirect, the bodies)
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
    // the library setup makes after the service: read when a download starts
    const held: { lib?: ModelLibrary } = {};
    const { h, media, use, agent, lib } = await setup({ media: { library: () => held.lib, fetch: { hubBase: `http://127.0.0.1:${port}`, hosts: ['127.0.0.1'], drive: async () => DRIVE } } });
    held.lib = lib;
    media.studio.recipes = () => [tiny];
    const models = path.join(media.report().installs[0]!.install.root, 'ComfyUI', 'models');
    for (const f of ['vae', 'text_encoders', 'diffusion_models']) fs.mkdirSync(path.join(models, f), { recursive: true });
    const s = agent(), other = agent();
    const offered = (await use(s, 'media_models', {})).json!;
    expect(offered.recipes[0]).toMatchObject({ id: Z.id, ready: 'unknown', download_offer: { files: 3, size: '90 KB' } });
    expect(await use(s, 'media_download', { recipe: 'nope' })).toMatchObject({ success: false, text: expect.stringMatching(/^There is no recipe with that id now: media_models lists them\. Nothing was downloaded\./) });
    const started = await use(s, 'media_download', { recipe: Z.id });
    expect(started.json).toMatchObject({ recipe: Z.id, state: 'running', total: '90 KB', next: expect.stringMatching(/media_models/) });
    expect(await use(other, 'media_download', { recipe: Z.id, cancel: true })).toMatchObject({ success: false, text: expect.stringMatching(/^No download of Tiny Image's files that you started is running\. \[NOT_FOUND\]$/) });
    await media.fetcher.settled();
    const after = (await use(s, 'media_models', {})).json!;
    expect(after.download).toMatchObject({ recipe: Z.id, state: 'done', files: [{ state: 'done', verified: true }, { state: 'done', verified: true }, { state: 'done', verified: true }] });
    expect(after.recipes[0].download_offer).toBeUndefined();
    for (const [i, f] of tiny.files.entries()) expect(fs.readFileSync(path.join(models, f.folder, f.name)).equals(bodies[i]!)).toBe(true);
    const history = h.ctx.store.readEvents({ entityType: 'session' }).filter((e) => e.type === 'agent.tool.media_download');
    // the start is the agent's, in the history; the other agent's cancel was refused before anything was asked of the download
    expect(history.map((e) => [e.entityId, e.actor.kind, (e.payload as { outcome: string }).outcome])).toEqual([[s.id, 'agent', 'done']]);
  }, 60_000);
});

// ------------------------------------------------------------------------------------------------ Local models

const REPO = 'someone/Tiny-8B-GGUF', REV = 'c'.repeat(40);
/** The start of a GGUF file as llama.cpp writes it (the layer facts the window is judged by), then filler. */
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
async function hub(): Promise<{ base: string; asked: string[] }> {
  const asked: string[] = [];
  const listing = { id: REPO, sha: REV, gated: false, tags: ['gguf', 'license:mit'], gguf: { total: 8_030_261_248, architecture: 'llama', context_length: 131072 }, siblings: [{ rfilename: 'Tiny-8B-Q8_0.gguf', size: Q8.length, lfs: { sha256: sha(Q8), size: Q8.length } }] };
  const server = http.createServer((req, res) => {
    const p = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    asked.push(p);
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
  return { base: `http://127.0.0.1:${port}`, asked };
}

describe('Local models for an agent', () => {
  it('status, search, open, compare and download card placement; owner press downloads and verifies; cancel refuses card-started jobs', async () => {
    const hf = await hub();
    const { h, managed, lib, use, agent, turn } = await setup({ hubBase: hf.base });
    const s = agent();
    const actionId = await turn(s);
    const status = (await use(s, 'local_models_status', {}, actionId)).json!;
    // the test configuration's one endpoint, not running (nothing answers there)
    expect(status).toMatchObject({ servers: [{ id: 'strata', kind: 'configured endpoint', state: 'not-running', endpoint: 'strata', can_start: false }], hardware: { cards: [{ name: 'NVIDIA GeForce RTX 4080 SUPER', memory: '16.0 GiB', free: '14.0 GiB' }], ram: '64.0 GiB' }, transfers: [], your_tools: [...LOCAL_MODEL_TOOLS] });
    expect(status.one_press.state).toBe('offer');
    // the window the one-press setup offers is the longest that fits, never 32,768 by default when a longer one fits
    expect(status.one_press.model.window).toBe(status.one_press.model.window_default);
    expect(status.one_press.catalog_models.length).toBeGreaterThan(0);
    const found = (await use(s, 'local_models_search', { term: 'tiny' }, actionId)).json!;
    expect(found.results).toEqual([expect.objectContaining({ repo: REPO, downloads: 7 })]);
    expect(await use(s, 'local_models_search', { term: 'a&b' }, actionId)).toMatchObject({ success: false, text: expect.stringMatching(/\[BAD_REQUEST\]$/) });
    const opened = (await use(s, 'local_models_open', { repo: REPO }, actionId)).json!;
    expect(opened).toMatchObject({ repo: REPO, revision: REV, window_max: 131072, choices: [expect.objectContaining({ choice: '/Tiny-8B-Q8_0', label: 'Q8_0', offered: true })], downloads_to: { folder: path.join(h.config.paths!.home, 'Lattice Aspect', 'models') } });
    // compare places an informational model-compare card (does not wait) and downloads nothing
    const compared = (await use(s, 'local_models_compare', { targets: [REPO] }, actionId)).json!;
    expect(compared.card).toMatch(/^Shown to the person as model card [0-9a-f]{8}\. Nothing downloads or is set up until they press it there/);
    expect(managed.components(s.id).components.filter((c) => c.type === 'model-compare')).toHaveLength(1);
    expect(lib.setView()).toBeNull();
    // download: neither or both forms refused; unknown catalog model refused; then places a model-choice card without downloading
    expect(await use(s, 'local_models_download', {}, actionId)).toMatchObject({ success: false, text: expect.stringMatching(/^Name a catalog model/) });
    expect(await use(s, 'local_models_download', { model: 'x', repo: REPO, revision: REV, choice: '/Tiny-8B-Q8_0' }, actionId)).toMatchObject({ success: false, text: 'Send a catalog model or a Hugging Face choice, not both. [BAD_REQUEST]' });
    expect(await use(s, 'local_models_download', { model: 'not-in-the-catalog' }, actionId)).toMatchObject({ success: false, text: 'There is no model with that id in the catalog. [NOT_FOUND]' });
    const proposed = (await use(s, 'local_models_download', { repo: REPO, revision: REV, choice: '/Tiny-8B-Q8_0' }, actionId)).json!;
    expect(proposed.card).toMatch(/^Shown to the person as model card [0-9a-f]{8}\. Nothing downloads or is set up until they press it there/);
    expect(proposed.card_id).toBeTruthy();
    // Trusted agent included: nothing downloaded until the owner presses Download on the card
    expect(lib.setView()).toBeNull();
    const card = managed.component(s.id, proposed.card_id);
    expect(card).toMatchObject({ type: 'model-choice', state: 'open', origin: { tool: 'local_models_download' } });
    // paused: owner's press on the card is refused in the pause's own words
    await h.ctx.pause.setLevel('hold', 'test');
    try { await expect(managed.actComponent(s.id, card.id, { rev: card.rev, interactionId: 'press-paused01', action: 'download-1' })).rejects.toMatchObject({ code: 'PAUSED', message: expect.stringMatching(/Nothing was downloaded\.$/) }); }
    finally { await h.ctx.pause.setLevel('off', 'test'); }
    // owner presses Download on the card -> starts real set download, verifies file, end hook writes 'done' on the card
    const pressed = await managed.actComponent(s.id, card.id, { rev: card.rev, interactionId: 'press-dl0001', action: 'download-1' });
    expect(pressed.state).toBe('acted');
    const setId = (pressed.interactions.at(-1) as { outcome?: { set?: string } }).outcome!.set!;
    // agent cannot cancel a download started from a card (B5 wording)
    expect(await use(s, 'local_models_cancel', { id: setId }, actionId)).toMatchObject({ success: false, text: 'There is no download or setup with that id among the ones you started. A download or setup started from a model card is cancelled on the card or in Local models. [NOT_FOUND]' });
    await lib.settledSet();
    expect(fs.readFileSync(path.join(h.config.paths!.home, 'Lattice Aspect', 'models', 'someone--Tiny-8B-GGUF', 'Tiny-8B-Q8_0.gguf')).equals(Q8)).toBe(true);
    expect((managed.component(s.id, card.id).body as { ended?: Array<{ job: string; state: string }> }).ended).toEqual([expect.objectContaining({ job: setId, state: 'done' })]);
    expect(await use(s, 'local_models_progress', { id: '0badf00d', wait_seconds: 0 }, actionId)).toMatchObject({ success: false, text: expect.stringMatching(/\[NOT_FOUND\]$/) });
    // servers: an id that is not one is refused in one sentence
    expect(await use(s, 'local_models_start', { server: 'abcdef12' }, actionId)).toMatchObject({ success: false, text: 'There is no model server with that id: local_models_status lists them. [NOT_FOUND]' });
    expect(await use(s, 'local_models_stop', { server: 'Nope!' }, actionId)).toMatchObject({ success: false, text: 'There is no model server with that id: local_models_status lists them. [NOT_FOUND]' });
    // nothing personal went to the stand-in Hugging Face, and only its own addresses were asked
    expect(hf.asked.every((x) => x === '/api/models' || x.startsWith(`/api/models/${REPO}`) || x.startsWith(`/${REPO}/resolve/`) || x === '/storage/q8')).toBe(true);
    expect(h.ctx.store.readEvents({ entityType: 'session' }).filter((e) => e.type === 'agent.tool.local_models_download').map((e) => (e.payload as { outcome: string }).outcome)).toEqual(['refused', 'done']);
  }, 120_000);

  it('setup: local_models_setup places a model-choice card; owner press starts stand-in setup; owner cancel writes cancelled onto the card', async () => {
    const { h, managed, use, agent, turn } = await setup();
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const steps: OneClickSteps = { run: Object.fromEntries(ONECLICK_STEPS.map((id) => [id, async () => { calls.push(id); if (id === 'model') await gate; return { detail: `${id} done.` }; }])) as OneClickSteps['run'], cancel: async () => { release(); } };
    h.ctx.localOneClick = new OneClick({ dataDir: h.config.dataDir, steps, deps: () => ({ ...oneClickDeps(h.ctx), hardware: () => NV16, catalog: () => localCatalog(h.ctx).report(NV16), drive: async () => DRIVE }) });
    cleanup.push(() => h.ctx.localOneClick?.shutdown());
    // re-bind ModelCards after replacing ctx.localOneClick so its end hook attaches to this OneClick instance
    const cards = new ModelCards(h.ctx);
    cleanup.push(() => cards.close());
    (managed as unknown as { deps: { componentActions?: (type: string) => unknown } }).deps.componentActions = (type) => (type === 'model-choice' || type === 'model-compare' ? cards.port : undefined);
    const s = agent();
    const actionId = await turn(s);
    const proposed = (await use(s, 'local_models_setup', {}, actionId)).json!;
    expect(proposed.card).toMatch(/^Shown to the person as model card [0-9a-f]{8}\. Nothing downloads or is set up until they press it there/);
    // nothing started before owner press
    expect(h.ctx.localOneClick.view()).toBeNull();
    const card = managed.component(s.id, proposed.card_id);
    expect(card).toMatchObject({ type: 'model-choice', state: 'open', origin: { tool: 'local_models_setup' } });
    // paused: owner's press on the card is refused in the pause's own words
    await h.ctx.pause.setLevel('hold', 'test');
    try { await expect(managed.actComponent(s.id, card.id, { rev: card.rev, interactionId: 'press-p0001', action: 'setup-1' })).rejects.toMatchObject({ code: 'PAUSED', message: expect.stringMatching(/Nothing was set up\.$/) }); }
    finally { await h.ctx.pause.setLevel('off', 'test'); }
    // owner presses Download and set up -> starts stand-in setup
    const pressed = await managed.actComponent(s.id, card.id, { rev: card.rev, interactionId: 'press-set01', action: 'setup-1' });
    const runId = (pressed.interactions.at(-1) as { outcome?: { run?: string } }).outcome!.run!;
    expect(h.ctx.localOneClick.view()).toMatchObject({ id: runId, state: 'running' });
    // agent can follow progress by id, but cannot cancel a card-started setup (B5)
    const waiting = (await use(s, 'local_models_progress', { id: runId, wait_seconds: 1 }, actionId)).json!;
    expect(waiting).toMatchObject({ id: runId, state: 'running', step: 'model', next: expect.stringMatching(/again/) });
    expect(await use(s, 'local_models_cancel', { id: runId }, actionId)).toMatchObject({ success: false, text: expect.stringMatching(/cancelled on the card or in Local models\. \[NOT_FOUND\]$/) });
    // owner cancels on the card (POST /api/local/oneclick/cancel -> oneClick.cancel()) -> card records 'cancelled' durably
    const cancelled = await h.ctx.localOneClick.cancel();
    expect(cancelled).toMatchObject({ id: runId, state: 'cancelled' });
    expect((managed.component(s.id, card.id).body as { ended?: Array<{ job: string; state: string }> }).ended).toEqual([expect.objectContaining({ job: runId, state: 'cancelled' })]);
    expect(managed.component(s.id, card.id).text).toContain('The set-up it started was cancelled');
    expect(calls).toEqual(['folders', 'engine', 'model']);
  }, 60_000);

  it('outside-woken turns place no model card and download or start nothing on compare, download and setup', async () => {
    const hf = await hub();
    const { h, managed, lib, agent, turn } = await setup({ hubBase: hf.base });
    const s = agent();
    const actionId = await turn(s);
    const action = managed.snapshot(s.id).actions.find((x) => x.id === actionId)!;
    const teams = h.ctx.rooms.teams as unknown as { outsideWoken(a?: { key: string }): boolean }, real = teams.outsideWoken.bind(teams);
    teams.outsideWoken = (a) => a?.key === action.key || real(a);
    try {
      const callWithKey = async (name: string, input: unknown) => {
        const host = (h.ctx.agents.managed as unknown as { deps: { hostTools: (ses: ManagedSession, act: ManagedAction) => HostTools | undefined } }).deps.hostTools(s, action)!;
        const r = await host.call(name, input, { callId: `${action.id}:${name}` });
        return JSON.parse(r.text) as Record<string, unknown>;
      };
      const cmp = await callWithKey('local_models_compare', { targets: [REPO] });
      const dl = await callWithKey('local_models_download', { repo: REPO, revision: REV, choice: '/Tiny-8B-Q8_0' });
      const su = await callWithKey('local_models_setup', {});
      for (const r of [cmp, dl, su]) expect(r.card).toBe('Not shown: this turn was woken by an outside event; nothing was downloaded.');
      expect(managed.components(s.id).total).toBe(0);
      expect(lib.setView()).toBeNull();
    } finally { teams.outsideWoken = real; }
  }, 60_000);
});
