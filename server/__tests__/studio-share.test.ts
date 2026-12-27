import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { call, submitLikeARuntime, waitFor } from './helpers.js';
import { fixture } from '../collab/projects/__tests__/standin.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { HostTools, RuntimeAdapter, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { LocalMedia } from '../local-media/service.js';
import { attachStudioShare, studioShare } from '../local-media/share.js';
import { createRemoteApp } from '../app.js';
import { MINIMAX_H3_T2V as H3 } from '../../shared/local-media-recipe-h3.js';
import { ownRecipeId } from '../../shared/local-media-own.js';
import { promptControl } from '../../shared/local-media-recipes.js';
import type { ApiGraph } from '../../shared/local-media-generate.js';
import { ARTIFACT_COMMAND_TYPES } from '../../shared/collab/artifacts.js';
import { SHARE_EVENTS, SHARE_NONE, SHARE_NONE_OFF, SHARE_NO_REMOVAL } from '../../shared/local-media-share.js';
import { isStudioResultMessage } from '../../shared/collab/wake.js';
import type { ManagedAction, ManagedConfig, ManagedSession } from '../../shared/unified.js';

/**
 * Sharing what you make (2026-11-23; server/local-media/share.ts, docs/LOCAL-MEDIA.md "Sharing what you make"): a Creative
 * Studio result into a Shared project, through Shared projects' own artifact path and room. The Shared projects engine is
 * the collab package's own stand-in (projects/__tests__/standin.ts, the supervisor's seam: no process), its artifact and room
 * ops answered here and recorded; ComfyUI is fixtures/fake-comfyui.cjs on a free port (no real ComfyUI, model or card); the
 * agents' runtime is a stand-in that finishes its turn at once. No network, no real agent, every folder the test's own.
 *
 * Caps: at most one stand-in ComfyUI per test (its life 30 s), ended in afterEach by its handle; no engine process; each
 * wait has its own limit.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const COMFY = path.join(here, 'fixtures', 'fake-comfyui.cjs');
const SP = `sp_${'a'.repeat(32)}`;
const DEVICE = '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo';
const HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', DOOR_ORIGIN = `https://${HOST}`;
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
const standin = (_command: string, args: string[], options: SpawnOptions) => {
  if (children.length >= 1) throw new Error('test cap: one stand-in ComfyUI per test');
  const c = nodeSpawn(process.execPath, [COMFY, ...args], { ...options, env: { ...options.env, STANDIN_MODE: 'ok', STANDIN_LIFE_MS: '30000', STANDIN_MODELS: JSON.stringify(BOTH) } });
  children.push(c);
  return c;
};

/** A runtime that takes its message and finishes at once. */
const capture: RuntimeAdapter = { id: 'capture', start(s: RuntimeSpec, sink: RuntimeSink) {
  let finish!: (r: { state: 'finished' | 'failed'; error?: string }) => void;
  const done = new Promise<{ state: 'finished' | 'failed'; error?: string }>((r) => { finish = r; });
  sink.process?.({ pid: 700651, createdAt: '133700000000000651', executable: 'C:\\synthetic\\runtime.exe' });
  const submitted = submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => { sink.identified?.(`native-${s.osId}`); sink.acknowledged(`turn-${s.actionId}`); });
  setTimeout(() => void submitted.then((ok) => { if (ok) finish({ state: 'finished' }); }), 5);
  return { generation: s.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative' as const, close: async () => { finish({ state: 'finished' }); }, interrupt: async () => 'fixture' };
} } as RuntimeAdapter;

const TRUSTED: ManagedConfig = { model: 'm', policy: 'review', role: 'review', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true };

interface Asked { op: string; body: Record<string, any> }

/**
 * The app with the Shared projects stand-in engine (its artifact and room ops answered and recorded here), a stand-in
 * ComfyUI added as an install, a ManagedSessions of the test's own with the app's own turnTools, and one shared project
 * attached to a local project (the side table, as a share made it).
 */
async function setup(o: { attach?: boolean; refuseMessage?: boolean } = {}) {
  const f = await fixture();
  void f.ctx.rooms.stop();
  const turnTools = (f.ctx.agents.managed as unknown as { deps: { hostTools: (s: ManagedSession, a: ManagedAction) => HostTools | undefined } }).deps.hostTools;
  const managed = new ManagedSessions({ config: f.config, store: f.ctx.store, providers: f.ctx.providers, operations: f.ctx.orchestration.store, files: f.ctx.files, notes: f.ctx.notes, adapters: { grok: capture }, trust: f.ctx.trust, checkWriter: async () => undefined, hostTools: turnTools, turnTools: { registry: f.ctx.turnTools } });
  cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
  f.ctx.agents.managed = managed;
  await f.ctx.localMedia?.shutdown();
  const media = new LocalMedia({ dataDir: f.config.dataDir, pause: f.ctx.pause, spawn: standin, pollMs: 100, graceMs: 500, guardEveryMs: 60_000, followEveryMs: 50, commandLineOf: async () => null, quickPorts: [await freePort()] });
  cleanup.push(() => media.shutdown());
  f.ctx.localMedia = media;
  await media.addInstalls({ folder: comfyFolder() });
  attachStudioShare(f.ctx);
  // the engine's artifact and room ops, answered as the engine answers them, and recorded
  const asked: Asked[] = [];
  let n = 0;
  const child = f.world.current!;
  const send = child.send.bind(child);
  child.send = (message: unknown, callback?: (error: Error | null) => void) => {
    const m = message as { kind?: string; id?: string; op?: string; body?: Record<string, unknown> };
    if (m?.kind !== 'request' || !/^(artifact|room)\./.test(m.op ?? '')) return send(message, callback);
    callback?.(null);
    const body = JSON.parse(JSON.stringify(m.body ?? {}));
    asked.push({ op: m.op!, body });
    const id = `${DEVICE}:c${String(++n).padStart(32, '0')}`;
    const result = m.op === 'artifact.create' ? { ok: true, artifactId: id, versionId: id, commandKey: id.replace(':', '/'), durability: 'accepted', code: null }
      : m.op === 'room.post' ? (o.refuseMessage ? { ok: true, messageId: id, commandKey: id.replace(':', '/'), durability: 'rejected', code: 'not-allowed' } : { ok: true, messageId: id, commandKey: id.replace(':', '/'), durability: 'accepted', code: null })
      : { ok: false, code: 'not-found', message: 'not answered by this test' };
    queueMicrotask(() => child.emit('message', JSON.parse(JSON.stringify({ kind: 'reply', id: m.id, ok: true, result }))));
    return true;
  };
  const local = await f.local('Garden plans');
  const folder = f.ctx.store.state.projects.find((p) => p.id === local.id)!.rootPath!;
  if (o.attach !== false) f.service.table.put({ sharedProjectId: SP, localProjectId: local.id, role: 'host', memberRole: 'owner', name: 'Garden plans', hostDeviceId: null, requestKey: null });
  const tools = (s: ManagedSession, actionId: string = randomUUID()) => turnTools(s, { id: actionId } as ManagedAction);
  const names = (s: ManagedSession) => tools(s)?.specs.map((t) => t.name) ?? [];
  const use = async (s: ManagedSession, name: string, input: unknown, actionId: string = randomUUID()) => {
    const r = await tools(s, actionId)!.call(name, input, { callId: `${actionId}:call-${randomUUID().slice(0, 8)}` });
    return { ...r, json: r.success ? JSON.parse(r.text) as Record<string, any> : undefined };
  };
  const agent = (config: Partial<ManagedConfig> = {}, projectId: string | null = local.id) => managed.create({ provider: 'grok', idempotencyKey: randomUUID(), title: 'Painter', ...(projectId ? { projectId } : {}), config: { ...TRUSTED, ...config } as ManagedConfig });
  /** The owner's Create, through the Studio's own route, waited to its end. */
  const create = async (prompt: string) => {
    const r = await f.act('POST', '/api/local-media/studio/create', { recipe: 'z-image-turbo', values: { prompt } });
    expect(r.status).toBe(200);
    await waitFor(() => (media.studio.item(r.json.id)?.state === 'done' ? true : undefined), 25_000);
    return r.json.id as string;
  };
  const report = async () => (await f.act('GET', '/api/local-media/studio/share')).json;
  return { f, media, managed, asked, local, folder, tools, names, use, agent, create, report };
}

describe('Share to a project: the owner\'s act', () => {
  it('adds exactly one artifact through Shared projects\' own path and one room message; a second press adds nothing; the event names ids only', async () => {
    const { f, media, asked, folder, create, report } = await setup();
    // listed: the one shared project this PC belongs to; nothing shared, the choice off
    expect(await report()).toEqual({ collab: true, projects: [{ projectId: SP, name: 'Garden plans', canShare: true }], auto: null, shares: [], removal: SHARE_NO_REMOVAL });
    const runId = await create('A red fox sitting in fresh snow by a pine.');
    expect(asked).toEqual([]);
    const shared = await f.act('POST', `/api/local-media/studio/results/${runId}/share`, { projectId: SP });
    expect(shared.status).toBe(200);
    const file = media.studio.fileOnDisk(runId);
    expect(shared.json).toMatchObject({ runId, file: 0, projectId: SP, projectName: 'Garden plans', path: `Creative Studio/${file.filename}`, by: { kind: 'owner' }, auto: false, durability: 'accepted', messageId: expect.stringContaining(DEVICE) });
    // one artifact and one message, in that order, through the engine's own ops
    expect(asked.map((a) => a.op)).toEqual(['artifact.create', 'room.post']);
    const [art, msg] = asked as [Asked, Asked];
    expect(art.body).toMatchObject({ projectId: SP, scopeId: 'project', path: `Creative Studio/${file.filename}`, kind: 'file', mediaType: 'image/png' });
    // named by its file, as the Artifacts tab names one with no name typed (Shared projects' preview reads the kind from it)
    expect(art.body.name).toBeUndefined();
    expect(art.body.requestKey).toMatch(/^lsa-[0-9a-f]{40}$/);
    // the file the engine reads: in the shared project's own folder, with exactly the result's bytes
    expect(path.resolve(art.body.file)).toBe(path.resolve(fs.realpathSync(path.join(folder, 'Creative Studio', file.filename))));
    expect(sha(fs.readFileSync(art.body.file))).toBe(sha(fs.readFileSync(file.path)));
    expect(art.body.note).toContain('Description: A red fox sitting in fresh snow by a pine.');
    expect(art.body.note).toContain('Model: Z-Image Turbo · text to image');
    expect(art.body.note).toMatch(/Settings: Shape · Square/);
    expect(art.body.note).toContain('Made by: the person who shared it, in Creative Studio');
    expect(msg.body).toMatchObject({ projectId: SP, conversationId: 'main', parentId: null, mentions: { people: [], agents: [] }, refs: [] });
    expect(msg.body.body).toBe(`New picture ready: “A red fox sitting in fresh snow by a pine.” (Z-Image Turbo · text to image). It is in this project's artifacts as Creative Studio/${file.filename}.`);
    // room wake-ups (list 2): a receiving PC knows this message as a Creative Studio result by its sentence alone
    expect(isStudioResultMessage(msg.body.body)).toBe(true);
    // nothing of this PC's folders in what the project receives (the engine's own `file` is read on this device only)
    for (const text of [art.body.note, art.body.path, msg.body.body]) {
      expect(text).not.toContain(f.config.dataDir);
      expect(text).not.toContain(path.dirname(file.path));
      expect(text).not.toContain(folder);
    }
    // a second press, and the same through the choice: the same record, nothing sent again
    expect((await f.act('POST', `/api/local-media/studio/results/${runId}/share`, { projectId: SP })).json).toEqual(shared.json);
    expect(asked).toHaveLength(2);
    expect((await report()).shares).toEqual([shared.json]);
    // the event: one, with ids and kinds only
    const events = f.ctx.store.readEvents().filter((e) => e.type === SHARE_EVENTS.creativeShared);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ entityType: 'project', actor: { kind: 'user' }, payload: { sharedProjectId: SP, artifactId: shared.json.artifactId, versionId: shared.json.versionId, messageId: shared.json.messageId, kind: 'image', runId, by: 'owner', auto: false } });
    expect(JSON.stringify(events[0]!.payload)).not.toContain('fox');
    // the event names a later slice will record are data only: nothing records them now
    expect(f.ctx.store.readEvents().filter((e) => e.type === SHARE_EVENTS.localModelReady || e.type === SHARE_EVENTS.downloadFinished)).toEqual([]);
  }, 90_000);

  it('another file under that name is never replaced; a message the host refuses is said; there is no un-share, and the report says why', async () => {
    const { f, media, asked, folder, create } = await setup({ refuseMessage: true });
    const runId = await create('A lighthouse on rocks at night.');
    const file = media.studio.fileOnDisk(runId);
    write(path.join(folder, 'Creative Studio', file.filename), 'someone\'s own file');
    const shared = await f.act('POST', `/api/local-media/studio/results/${runId}/share`, { projectId: SP });
    expect(shared.status).toBe(200);
    expect(shared.json.path).toBe(`Creative Studio/${file.filename.replace(/\.png$/, '')}-${runId}.png`);
    expect(fs.readFileSync(path.join(folder, 'Creative Studio', file.filename), 'utf8')).toBe('someone\'s own file');
    expect(shared.json).toMatchObject({ messageId: null, messageProblem: 'The project\'s host did not accept the message (not-allowed).' });
    expect(asked.map((a) => a.op)).toEqual(['artifact.create', 'room.post']);
    // the artifact path has no removal (its commands: create, propose, accept, reserve, release, comment), so neither has this
    expect(ARTIFACT_COMMAND_TYPES.some((t) => /remove|delete|withdraw/.test(t))).toBe(false);
    expect((await f.act('POST', `/api/local-media/studio/results/${runId}/unshare`, { projectId: SP })).status).toBe(404);
    expect((await f.act('GET', '/api/local-media/studio/share')).json.removal).toBe(SHARE_NO_REMOVAL);
  }, 90_000);
});

describe('the per-project choice: off by default, only what is made after it, stops at once', () => {
  it('nothing is shared without the act or the choice; on, each new result is shared once; off, nothing more', async () => {
    const { f, asked, create, report } = await setup();
    const before = await create('A heron at dawn.');
    await new Promise((r) => setTimeout(r, 300));
    expect(asked).toEqual([]);
    expect((await report()).auto).toBeNull();
    const on = await f.act('POST', '/api/local-media/studio/share/auto', { projectId: SP });
    expect(on.status).toBe(200);
    expect(on.json.auto).toMatchObject({ projectId: SP, name: 'Garden plans', since: expect.any(String) });
    // what was made before it was turned on is never shared by it
    await new Promise((r) => setTimeout(r, 300));
    expect(asked).toEqual([]);
    const after = await create('A night market street with lanterns.');
    await waitFor(() => (asked.length >= 2 ? true : undefined), 10_000);
    expect(asked.map((a) => a.op)).toEqual(['artifact.create', 'room.post']);
    expect((await report()).shares).toEqual([expect.objectContaining({ runId: after, auto: true, by: { kind: 'owner' } })]);
    expect((await report()).shares.some((r: { runId: string }) => r.runId === before)).toBe(false);
    // made here for someone else (2026-12-22, docs/SHARED-COMPUTE.md): the same result, theirs, is never shared from here
    const made = f.ctx.localMedia!.generate.studioRuns().find((r) => r.id === before)!, now = { ...made.studio!, requestedAt: new Date().toISOString() };
    studioShare(f.ctx).finished({ ...made, studio: now, guest: 'pr_someone' });
    await new Promise((r) => setTimeout(r, 300));
    expect(asked).toHaveLength(2);
    expect((await report()).auto).not.toHaveProperty('problem');
    // off: at once
    expect((await f.act('POST', '/api/local-media/studio/share/auto', { projectId: null })).json.auto).toBeNull();
    await create('A lighthouse beam over calm water.');
    await new Promise((r) => setTimeout(r, 400));
    expect(asked).toHaveLength(2);
    // a project this PC does not hold, or a body that is not one, is refused
    expect((await f.act('POST', '/api/local-media/studio/share/auto', { projectId: `sp_${'b'.repeat(32)}` })).status).toBe(404);
    expect((await f.act('POST', '/api/local-media/studio/share/auto', { projectId: 'garden' })).status).toBe(400);
  }, 120_000);
});

describe('media_share: who may share what', () => {
  it('handed only with media_create\'s permissions in a shared project\'s conversation; shares only the agent\'s own run; a shared run gets no media tool at all', async () => {
    const { f, use, names, tools, agent, create, asked, local, media } = await setup();
    const s = agent();
    expect(names(s).filter((n) => n.startsWith('media_'))).toEqual(['media_models', 'media_create', 'media_result', 'media_cancel', 'media_download', 'media_share']);
    // usage (the 2026-11-13 rule): what media_share adds to such a turn's tool definitions, as the tool bridge lists it
    const spec = tools(s)!.specs.find((t) => t.name === 'media_share')!;
    const { $schema: _d, ...inputSchema } = z.toJSONSchema(spec.input) as Record<string, unknown>;
    void _d;
    const bytes = JSON.stringify({ name: spec.name, description: spec.description, inputSchema }).length;
    console.log(`[studio share] media_share adds ${bytes} bytes (about ${Math.round(bytes / 4)} tokens) to a turn of an agent in a shared project's conversation`);
    expect(bytes).toBeLessThan(800);
    // a reviewer below Trusted changes nothing: no media_share; a conversation of a project that is not shared: none either
    expect(names(agent({ approvals: 'scoped', role: 'review', policy: 'review' }))).not.toContain('media_share');
    const elsewhere = await f.local('Not shared');
    expect(names(agent({}, elsewhere.id))).not.toContain('media_share');
    expect(names(agent({}, null))).not.toContain('media_share');
    // the owner's run is not the agent's to share: the same answer as a run that does not exist
    const owners = await create('A red fox.');
    expect(await use(s, 'media_share', { run_id: owners })).toMatchObject({ success: false, text: 'There is no media run with that id among the ones you started. [NOT_FOUND]' });
    expect(await use(s, 'media_share', { run_id: owners, project: SP })).toMatchObject({ success: false, text: expect.stringMatching(/^Invalid arguments/) });
    expect(asked).toEqual([]);
    // its own run: shared as the agent's, with one message
    const made = (await use(s, 'media_create', { recipe: 'z-image-turbo', prompt: 'A kingfisher over a stream.' })).json!;
    await waitFor(() => (media.studio.item(made.run_id)?.state === 'done' ? true : undefined), 25_000);
    const other = agent({}, local.id);
    expect(await use(other, 'media_share', { run_id: made.run_id })).toMatchObject({ success: false, text: 'There is no media run with that id among the ones you started. [NOT_FOUND]' });
    const shared = await use(s, 'media_share', { run_id: made.run_id });
    expect(shared.json).toMatchObject({ shared_to: 'Garden plans', path: expect.stringMatching(/^Creative Studio\/Z_Image_Turbo_\d+_\.png$/), durability: 'accepted', message_posted: true });
    expect(asked.map((a) => a.op)).toEqual(['artifact.create', 'room.post']);
    expect(asked[0]!.body.note).toContain('Made by: their agent “Painter”, with its media_create tool');
    expect(asked[1]!.body.body).toContain('made by their agent “Painter”');
    const history = f.ctx.store.readEvents().filter((e) => e.type === 'agent.tool.media_share' || e.type === SHARE_EVENTS.creativeShared);
    expect(history.map((e) => [e.type, e.actor.kind])).toEqual([[SHARE_EVENTS.creativeShared, 'agent'], ['agent.tool.media_share', 'agent']]);
    // a conversation made for a shared run (someone else's request on this PC): its project's tools only, and no media tool
    const run = agent();
    (f.ctx.rooms as unknown as { sharedRunOf: (by: { sessionId?: string }) => unknown }).sharedRunOf = (by) => (by.sessionId === run.id ? { roomId: 'r', deliveryId: 'd', sessionId: run.id, state: 'admitted' } : undefined);
    expect(names(run).filter((n) => /^(media_|local_models_)/.test(n))).toEqual([]);
    // with Shared projects off: not handed
    const collab = f.ctx.collab;
    f.ctx.collab = undefined;
    expect(names(s)).not.toContain('media_share');
    f.ctx.collab = collab;
  }, 120_000);
});

/** One of the owner's own workflows ("Yours" in the Studio), as local-agent-tools.test.ts adds it, its negative prompt a
 * text that looks like a path on this PC. */
const OWN: ApiGraph = {
  '1': { class_type: 'UNETLoader', inputs: { unet_name: 'z_image_turbo_bf16.safetensors', weight_dtype: 'default' }, _meta: { title: 'Load Diffusion Model' } },
  '3': { class_type: 'KSampler', inputs: { seed: 42, steps: 20, cfg: 8, sampler_name: 'euler', scheduler: 'normal', denoise: 1, model: ['1', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] }, _meta: { title: 'KSampler' } },
  '5': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 384, batch_size: 1 }, _meta: { title: 'Empty Latent Image' } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: 'a lighthouse at dusk, oil painting', clip: ['1', 1] }, _meta: { title: 'Positive prompt' } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: 'D:\\Renders\\notes.txt', clip: ['1', 1] }, _meta: { title: 'Negative prompt' } },
  '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['1', 2] }, _meta: { title: 'VAE Decode' } },
  '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'Fox_Portrait', images: ['8', 0] }, _meta: { title: 'Save Image' } },
};

describe('the owner\'s own workflows: their results are shared as a shipped recipe\'s are', () => {
  it('by the owner\'s press and by an agent\'s media_share; with no description the note and the message name the workflow, never an empty quote, and a setting that looks like a path is left out', async () => {
    const { f, media, asked, use, agent } = await setup();
    const w = media.generate.addWorkflow({ name: 'Fox portrait', workflow: JSON.stringify(OWN) });
    // its settings as the owner ticked them in Edit settings: the steps and the negative prompt, no description
    media.generate.updateWorkflow(w.id, { settings: [{ node: '3', input: 'steps' }, { node: '7', input: 'text' }] });
    const id = ownRecipeId(w.id);
    expect(promptControl(media.studio.recipeOf(id)!)).toBeUndefined();
    // the owner's Create of a "Yours" card, through the Studio's own route, then Share to a project…
    const r = await f.act('POST', '/api/local-media/studio/create', { recipe: id, values: {} });
    expect(r.status).toBe(200);
    await waitFor(() => (media.studio.item(r.json.id)?.state === 'done' ? true : undefined), 25_000);
    const shared = await f.act('POST', `/api/local-media/studio/results/${r.json.id}/share`, { projectId: SP });
    expect(shared.status).toBe(200);
    expect(shared.json).toMatchObject({ runId: r.json.id, projectId: SP, path: expect.stringMatching(/^Creative Studio\/Fox_Portrait_\d+_\.png$/), by: { kind: 'owner' }, durability: 'accepted' });
    expect(asked.map((a) => a.op)).toEqual(['artifact.create', 'room.post']);
    expect(asked[0]!.body.note).not.toContain('Description:');
    expect(asked[0]!.body.note).toContain('Model: Fox portrait (their own ComfyUI workflow)');
    expect(asked[0]!.body.note).toContain('Settings: Steps · 20');
    expect(asked[0]!.body.note).not.toContain('Renders');
    expect(asked[1]!.body.body).toBe(`New picture ready (Fox portrait). It is in this project's artifacts as ${shared.json.path}.`);
    expect(isStudioResultMessage(asked[1]!.body.body)).toBe(true);
    // an agent's run of the same workflow, made with media_create (only its steps changed) and shared with media_share
    const s = agent();
    const made = (await use(s, 'media_create', { recipe: id, settings: { '3:steps': 8 } })).json!;
    await waitFor(() => (media.studio.item(made.run_id)?.state === 'done' ? true : undefined), 25_000);
    const viaAgent = await use(s, 'media_share', { run_id: made.run_id });
    expect(viaAgent.json).toMatchObject({ shared_to: 'Garden plans', durability: 'accepted', message_posted: true });
    expect(asked.map((a) => a.op)).toEqual(['artifact.create', 'room.post', 'artifact.create', 'room.post']);
    expect(asked[2]!.body.note).toContain('Settings: Steps · 8');
    expect(asked[2]!.body.note).toContain('Made by: their agent “Painter”, with its media_create tool');
    expect(asked[3]!.body.body).toBe(`New picture ready (Fox portrait, made by their agent “Painter”). It is in this project's artifacts as ${viaAgent.json.path}.`);
    for (const a of asked) expect(String(a.body.note ?? a.body.body)).not.toContain(f.config.dataDir);
  }, 120_000);
});

describe('the share routes: who may change anything', () => {
  it('the approval token and the app\'s Origin; through the remote door only reading; with Shared projects off or no project, one sentence', async () => {
    const { f, create, asked } = await setup({ attach: false });
    const runId = await create('A red fox.');
    // no project attached: one sentence and no project to choose
    expect((await f.act('GET', '/api/local-media/studio/share')).json).toMatchObject({ collab: true, projects: [], none: SHARE_NONE });
    expect((await f.act('POST', `/api/local-media/studio/results/${runId}/share`, { projectId: SP })).status).toBe(404);
    f.service.table.put({ sharedProjectId: SP, localProjectId: (await f.local('Garden plans')).id, role: 'host', memberRole: 'owner', name: 'Garden plans', hostDeviceId: null, requestKey: null });
    const url = `/api/local-media/studio/results/${runId}/share`;
    expect((await call(f.app, 'POST', url, { projectId: SP }, { 'x-agentic-os-approval': f.ctx.orchestration.approvalToken })).status).toBe(403);
    expect((await call(f.app, 'POST', url, { projectId: SP }, { origin: `http://127.0.0.1:${f.ctx.config.port}` })).status).toBe(403);
    expect((await call(f.app, 'POST', '/api/local-media/studio/share/auto', { projectId: SP }, { origin: `http://127.0.0.1:${f.ctx.config.port}` })).status).toBe(403);
    expect((await f.act('POST', url, { projectId: 'garden' })).status).toBe(400);
    expect((await f.act('POST', url, { projectId: SP, file: -1 })).status).toBe(400);
    expect((await f.act('POST', '/api/local-media/studio/results/zzzz/share', { projectId: SP })).status).toBe(404);
    expect(asked).toEqual([]);
    // the remote door: reads, never a share or the choice
    const client = path.join(f.root, 'client-build');
    write(path.join(client, 'index.html'), '<!doctype html><title>Lattice Aspect (stand-in build)</title>');
    const door = createRemoteApp(f.ctx, { clientDir: client });
    const served = { host: HOST, 'x-forwarded-host': HOST, 'x-forwarded-for': '100.64.0.7', 'x-forwarded-proto': 'https', 'tailscale-user-login': LOGIN };
    const viaServe = async (method: string, u: string, o: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) => {
      const headers: Record<string, string> = { ...served, ...(o.cookie ? { cookie: o.cookie } : {}), ...(method === 'GET' ? {} : { origin: DOOR_ORIGIN }), ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...o.headers };
      const res = await door.request(`https://${HOST}${u}`, { method, headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
      const text = await res.text();
      return { status: res.status, json: text ? JSON.parse(text) : null };
    };
    expect((await f.act('POST', '/api/remote/switch', { enabled: true })).status).toBe(200);
    const p = (await viaServe('POST', '/api/remote/pair', { body: { name: 'iPad' } })).json;
    expect((await f.act('POST', `/api/remote/pairings/${p.pairingId}/approve`)).status).toBe(200);
    const claim = await door.request(`https://${HOST}/api/remote/claim/${p.pairingId}`, { headers: { ...served, 'x-agentic-os-claim': p.claimSecret } });
    const cookie = claim.headers.get('set-cookie')!.split(';')[0]!;
    const token = { 'x-agentic-os-approval': f.ctx.orchestration.approvalToken };
    expect((await viaServe('GET', '/api/local-media/studio/share', { cookie })).json).toMatchObject({ collab: true, projects: [{ projectId: SP }] });
    for (const [u, body] of [[url, { projectId: SP }], ['/api/local-media/studio/share/auto', { projectId: SP }]] as const) {
      const got = await viaServe('POST', u, { cookie, body, headers: token });
      expect([u, got.status, got.json?.error]).toEqual([u, 403, 'Share to a project in Lattice Aspect on the PC, because it changes who sees your work. Through remote access you can see what is shared.']);
    }
    expect(asked).toEqual([]);
    // Shared projects off: one sentence; a share says the module is off
    f.ctx.collab = undefined;
    expect((await f.act('GET', '/api/local-media/studio/share')).json).toMatchObject({ collab: false, projects: [], none: SHARE_NONE_OFF });
    const off = await f.act('POST', url, { projectId: SP });
    expect([off.status, off.json.code]).toEqual([404, 'MODULE_OFF']);
  }, 90_000);
});
