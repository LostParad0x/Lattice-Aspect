import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { call, submitLikeARuntime, testApp, tmpDir, waitFor } from './helpers.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { OrchestrationStore } from '../orchestration/store.js';
import type { HostTools, RuntimeAdapter, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { MediaStudio, type StudioHost, type StudioTarget } from '../local-media/studio.js';
import type { LocalMedia } from '../local-media/service.js';
import { StudioCards, attachStudioCards, studioBodyOf, studioCards, studioEvidenceOf } from '../local-media/component.js';
import { mediaRunOf, ownMediaRun } from '../local/agent-tools-common.js';
import { coded } from '../lib/http.js';
import { Z_IMAGE_TURBO as Z } from '../../shared/local-media-recipe-zimage.js';
import { STUDIO_RESULT, type StudioResultBody } from '../../shared/components-studio.js';
import type { ComponentView } from '../../shared/components.js';
import type { MediaRunFile, MediaRunRecord } from '../../shared/local-media-generate.js';
import type { ComfyInstall } from '../../shared/local-media.js';
import type { StudioItem, StudioResultLive, StudioRunEvidence } from '../../shared/local-media-studio.js';
import type { ManagedAction, ManagedConfig, ManagedSession } from '../../shared/unified.js';

/**
 * The Creative Studio result, the Studio side (Phase 2, 2026-11-25; local-media/component.ts, docs/COMPONENTS.md "Phase 2").
 * Creative Studio's own MediaStudio runs over a stand-in StudioHost and a stand-in run store: no ComfyUI, GPU, model or
 * download. The one listener is a stand-in that answers /models/<folder> with the file names a test gives it, so Creative
 * Studio can list a recipe's files; it runs nothing. The agents run on a stand-in runtime that finishes at once.
 */
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) { try { await c(); } catch { /* the next one still runs */ } } });

/** A run store in memory, with what MediaStudio and the card read of MediaGenerate. */
class StandInGenerate {
  runs: MediaRunRecord[] = []; prepared: Array<{ id?: string; studio?: { values: Record<string, unknown> } }> = [];
  private readonly listeners = new Set<(r: MediaRunRecord) => void>();
  onFinished(fn: (r: MediaRunRecord) => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  ownWorkflows() { return []; }
  studioRuns() { return this.runs.filter((r) => !!r.studio); }
  noteOf(): string | undefined { return undefined; }
  busyWith(profile: string) { return this.runs.find((r) => r.state === 'running' && r.profile === profile); }
  inFlight(id: string) { return this.runs.some((r) => r.id === id && r.state === 'running'); }
  async startPrepared(p: { id?: string; profile: string; workflow: string; workflowName: string; settings: MediaRunRecord['settings']; studio?: MediaRunRecord['studio'] }) {
    this.prepared.push(p as never);
    const r: MediaRunRecord = { id: p.id!, profile: p.profile, profileName: 'Stand-in ComfyUI', install: 'inst1', workflow: p.workflow, workflowName: p.workflowName, state: 'running', startedAt: new Date().toISOString(), limitMin: 30, settings: p.settings, files: [], ...(p.studio ? { studio: p.studio } : {}) };
    this.runs.unshift(r);
    return r;
  }
  /** The run ends as the run store ends one: recorded, then each listener told. */
  finish(id: string, state: 'done' | 'failed' | 'stopped', more: Partial<MediaRunRecord> = {}) {
    const r = this.runs.find((x) => x.id === id)!;
    Object.assign(r, { state, endedAt: new Date().toISOString(), seconds: 42 }, more);
    for (const fn of [...this.listeners]) fn(r);
    return r;
  }
  async cancel(id: string) { return this.finish(id, 'stopped', { detail: 'Cancelled.' }); }
  removeRun(id: string) { this.runs = this.runs.filter((r) => r.id !== id); return { removed: id }; }
}

/** Answers /models/<folder> with the names it is given; nothing else. */
async function modelsStandIn(folders: Record<string, string[]>, unavailable?: () => boolean) {
  const server = http.createServer((req, res) => {
    const m = /^\/models\/([a-z_]+)$/.exec(req.url ?? '');
    if (m?.[1] === 'text_encoders' && unavailable?.()) { res.writeHead(503); res.end(); return; }
    res.writeHead(m ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(m ? folders[m[1]!] ?? [] : { error: 'not here' }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
  return (server.address() as AddressInfo).port;
}
const ALL_Z = { diffusion_models: ['z_image_turbo_bf16.safetensors'], text_encoders: ['qwen_3_4b.safetensors'], vae: ['ae.safetensors'] };

const capture: RuntimeAdapter = { id: 'capture', start(s: RuntimeSpec, sink: RuntimeSink) {
  let finish!: (r: { state: 'finished' | 'failed'; error?: string }) => void;
  const done = new Promise<{ state: 'finished' | 'failed'; error?: string }>((r) => { finish = r; });
  sink.process?.({ pid: 700660, createdAt: '133700000000000660', executable: 'C:\\synthetic\\runtime.exe' });
  const submitted = submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => { sink.identified?.(`native-${s.osId}`); sink.acknowledged(`turn-${s.actionId}`); });
  setTimeout(() => void submitted.then((ok) => { if (ok) finish({ state: 'finished' }); }), 5);
  return { generation: s.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative' as const, close: async () => { finish({ state: 'finished' }); }, interrupt: async () => 'fixture' };
} } as RuntimeAdapter;
const TRUSTED: ManagedConfig = { model: 'm', policy: 'review', role: 'review', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true };

/** The app, a managed service of the test's own bound to the card's port as app.ts binds it, and Creative Studio stood in. */
async function setup(o: { unavailable?: () => boolean; folders?: Record<string, string[]>; modulesOff?: string[]; settledNever?: boolean } = {}) {
  const h = testApp(o.modulesOff ? { modulesOff: o.modulesOff as never } : {});
  void h.ctx.rooms.stop();
  const turnTools = (h.ctx.agents.managed as unknown as { deps: { hostTools: (s: ManagedSession, a: ManagedAction) => HostTools | undefined } }).deps.hostTools;
  const deps = { config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { grok: capture }, trust: h.ctx.trust, checkWriter: async () => undefined, hostTools: turnTools, turnTools: { registry: h.ctx.turnTools }, componentActions: (type: string) => (type === 'studio-result' ? studioCards(h.ctx).port : undefined) } as unknown as ConstructorParameters<typeof ManagedSessions>[0];
  let managed = new ManagedSessions(deps);
  cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
  h.ctx.agents.managed = managed;
  await h.ctx.localMedia?.shutdown();
  const port = await modelsStandIn(o.folders ?? ALL_Z, o.unavailable), root = path.join(tmpDir(), 'ComfyUI_windows_portable');
  const install = { id: 'inst1', root, mainArg: 'ComfyUI\\main.py' } as ComfyInstall;
  const gen = new StandInGenerate(), starts: StudioTarget[] = [];
  let target: StudioTarget = { kind: 'running', profile: 'p1', name: 'Stand-in ComfyUI' };
  const host: StudioHost = {
    target: () => target, startFor: async (t) => { starts.push(t); throw coded('The stand-in never starts ComfyUI.', 'CONFLICT'); }, settled: () => (o.settledNever ? new Promise<void>(() => undefined) : Promise.resolve()),
    server: (id) => (id === 'p1' && target.kind === 'running' ? { name: 'Stand-in ComfyUI', port, install } : 'Stand-in ComfyUI is not running.'),
    runKey: (id) => (id === 'p1' && target.kind === 'running' ? 'p1:1' : undefined), profile: () => undefined, install: (id) => (id === 'inst1' ? install : undefined),
    pause: h.ctx.pause, closing: () => false, now: () => Date.now(),
  };
  const studio = new MediaStudio({ host, generate: gen as never });
  // ensureHardware (main, 2026-11-26): media_create reads the graphics card first; the stand-in has none to read
  const media = { studio, generate: gen, report: () => ({ installs: [install] }), ensureHardware: async () => undefined, shutdown: async () => undefined } as unknown as LocalMedia;
  if (!o.modulesOff?.includes('local-media')) { h.ctx.localMedia = media; attachStudioCards(h.ctx); }
  const cards = studioCards(h.ctx);
  cleanup.push(() => cards.stop());
  const tools = (s: ManagedSession, actionId: string) => turnTools(s, { id: actionId } as ManagedAction)!;
  const use = async (s: ManagedSession, name: string, input: unknown, actionId: string) => {
    const r = await tools(s, actionId).call(name, input, { callId: `${actionId}:call-${randomUUID().slice(0, 8)}` });
    return { ...r, json: r.success ? JSON.parse(r.text) as Record<string, any> : undefined };
  };
  const agent = () => managed.create({ provider: 'grok', idempotencyKey: randomUUID(), config: TRUSTED });
  const turn = async (s: ManagedSession) => {
    await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Make something.' });
    await waitFor(() => (['finished', 'failed', 'interrupted', 'unknown'].includes(managed.get(s.id).execution) ? true : undefined), 20_000);
    return managed.snapshot(s.id).actions.at(-1)!.id;
  };
  /** A card the way media_create makes one: an agent's turn calls it; answers the card and the run's id. */
  const created = async (s = agent(), prompt = 'A lighthouse on a basalt cliff at dusk.') => {
    const actionId = await turn(s), out = await use(s, 'media_create', { recipe: Z.id, prompt, seed: 1234 }, actionId);
    expect(out.success, out.text).toBe(true);
    const runId = out.json!.run_id as string;
    await waitFor(() => (gen.runs.some((r) => r.id === runId) ? true : undefined), 10_000);
    return { s, runId, out, card: () => cardOf(s.id, runId), actionId };
  };
  const cardOf = (sessionId: string, runId: string): ComponentView => managed.components(sessionId).components.find((c) => c.type === 'studio-result' && (c.body as StudioResultBody).runId === runId)!;
  /** A run ends done with a picture on disk where ComfyUI writes it. */
  const done = (runId: string) => {
    const f: MediaRunFile = { filename: `${runId}_00001_.png`, subfolder: 'studio', type: 'output', kind: 'image' } as MediaRunFile;
    const at = path.join(root, 'ComfyUI', 'output', 'studio', f.filename);
    fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, 'PNG stand-in');
    gen.finish(runId, 'done', { files: [f] });
    return at;
  };
  const restart = () => {
    managed.detachForQuit(false);
    managed = new ManagedSessions({ ...deps, componentSeam: undefined, operations: new OrchestrationStore(h.config.dataDir) } as typeof deps);
    cleanup.push(() => managed.shutdown());
    h.ctx.agents.managed = managed;
    return managed;
  };
  const act = (sessionId: string, c: ComponentView, action: string, interactionId = `press-${randomUUID().slice(0, 8)}`, door = false) => managed.actComponent(sessionId, c.id, { rev: c.rev, interactionId, action }, { door });
  return { h, get managed() { return managed; }, gen, studio, media, host, starts, cards, setTarget: (t: StudioTarget) => { target = t; }, agent, turn, use, created, cardOf, done, restart, act, root, turnTools };
}
const body = (c: ComponentView) => c.body as StudioResultBody;

describe('the card media_create places', () => {
  it('is in the agent\'s conversation and turn, says so in one line, ends with its snapshot first, and media_result draws no second card', async () => {
    const f = await setup(), { s, runId, out, card, actionId } = await f.created();
    expect(out.json!.card).toBe(`Shown to the person as Creative Studio result ${card().id.replace(/-/g, '').slice(0, 8)}.`);
    expect(card()).toMatchObject({ type: 'studio-result', state: 'open', origin: { kind: 'agent', actionId, tool: 'media_create', provider: 'grok' }, refs: [{ kind: 'studio-run', id: runId }] });
    expect(body(card())).toMatchObject({ runId, recipe: Z.id, kind: 'image', prompt: 'A lighthouse on a basalt cliff at dusk.', madeBy: { by: 'agent' } });
    expect(body(card()).ended).toBeUndefined();
    const file = f.done(runId);
    expect(body(card()).ended).toMatchObject({ state: 'done', seconds: 42, profileName: 'Stand-in ComfyUI', path: file });
    expect(card().evidence).toEqual([{ id: 'e1', kind: 'studio-run', at: expect.any(String), bytes: expect.any(Number) }]);
    const kept = f.managed.componentEvidence(s.id, card().id, 1).value as StudioRunEvidence;
    expect(kept).toMatchObject({ runId, recipe: Z.id, prompt: 'A lighthouse on a basalt cliff at dusk.', state: 'done', values: { prompt: 'A lighthouse on a basalt cliff at dusk.', seed: 1234 }, files: [{ index: 0, kind: 'image', filename: `${runId}_00001_.png`, path: file }] });
    expect(kept.cut).toBeUndefined();
    // media_result: shown in the conversation through the card, no journal card of its own
    const result = await f.use(s, 'media_result', { run_id: runId }, await f.turn(s));
    expect(result.json).toMatchObject({ state: 'done', shown_in_conversation: true });
    expect(f.h.ctx.orchestration.store.managedHistory.events.filter((e) => e.sessionId === s.id && (e.detail as Record<string, unknown> | undefined)?.aosMedia)).toEqual([]);
  }, 60_000);

  it('(2026-11-26) a turn woken by a Watcher outside source starts the run and places no card, now or when it ends; an ordinary turn is unchanged', async () => {
    const f = await setup(), s = f.agent(), actionId = await f.turn(s), action = f.managed.snapshot(s.id).actions.find((x) => x.id === actionId)!;
    const teams = f.h.ctx.rooms.teams as unknown as { outsideWoken(a?: { key: string }): boolean }, real = teams.outsideWoken.bind(teams);
    teams.outsideWoken = (a) => a?.key === action.key || real(a);
    try {
      const out = await f.turnTools(s, action)!.call('media_create', { recipe: Z.id, prompt: 'Woken from outside.' }, { callId: `${actionId}:call-outside` });
      expect(out.success, out.text).toBe(true);
      const json = JSON.parse(out.text) as Record<string, string>;
      expect(json.card).toBe('Not shown to the person as a card: this turn was woken by an outside event, whose work stays in its room. The run goes ahead.');
      await waitFor(() => (f.gen.runs.some((r) => r.id === json.run_id) ? true : undefined), 10_000);
      expect(f.cards.watching()).toBe(0);
      f.done(json.run_id!);
      expect(f.cards.startPass()).toBe(0);
      expect(f.managed.components(s.id).total).toBe(0);
    } finally { teams.outsideWoken = real; }
    // an ordinary turn of the same agent: its card as before
    const { card } = await f.created(s);
    expect(card()).toMatchObject({ type: 'studio-result' });
  }, 60_000);

  it('when the card is refused the run still goes ahead and the line says it was not shown', async () => {
    const f = await setup(), s = f.agent(), actionId = await f.turn(s);
    (f.managed as { placeComponent: unknown }).placeComponent = () => { throw coded('Nothing was shown: this conversation already holds 500, as many as one may.', 'CONFLICT'); };
    const out = await f.use(s, 'media_create', { recipe: Z.id, prompt: 'A fox in the snow.' }, actionId);
    expect(out.success, out.text).toBe(true);
    expect(out.json!.card).toBe('Not shown to the person as a card (Nothing was shown: this conversation already holds 500, as many as one may.); the run goes ahead.');
    await waitFor(() => (f.gen.runs.some((r) => r.id === out.json!.run_id) ? true : undefined), 10_000);
    expect(f.managed.components(s.id).total).toBe(0);
  }, 60_000);

  it('a run the person starts in Creative Studio places no card anywhere, and its end writes nothing', async () => {
    const f = await setup(), s = f.agent();
    const item = await f.studio.create({ recipe: Z.id, values: { prompt: 'Mine, from the Studio.' } });
    await waitFor(() => (f.gen.runs.some((r) => r.id === item.id) ? true : undefined), 10_000);
    expect(mediaRunOf(f.h.config.dataDir, item.id)).toBeUndefined();
    f.done(item.id);
    expect(f.cards.ended(item.id)).toBe(0);
    expect(f.managed.components(s.id).total).toBe(0);
  }, 60_000);

  it('an attempt that ends before ComfyUI has it (a file missing) is seen by the watch and ends the card', async () => {
    const f = await setup({ folders: { diffusion_models: ['z_image_turbo_bf16.safetensors'], text_encoders: [], vae: ['ae.safetensors'] } }), s = f.agent(), actionId = await f.turn(s);
    const out = await f.use(s, 'media_create', { recipe: Z.id, prompt: 'A heron.' }, actionId);
    expect(out.success, out.text).toBe(true);
    const runId = out.json!.run_id as string;
    expect(f.cards.watching()).toBe(1);
    await waitFor(() => (f.studio.item(runId)?.state === 'failed' ? true : undefined), 10_000);
    f.cards.check();
    expect(f.cards.watching()).toBe(0);
    expect(body(f.cardOf(s.id, runId)).ended).toMatchObject({ state: 'failed', failure: expect.stringContaining('qwen_3_4b.safetensors') });
    expect(f.gen.runs).toEqual([]);
  }, 60_000);
});

describe('Make again from the card', () => {
  it('starts the same recipe with the record\'s values and a new seed, as the person\'s press, and places a new card', async () => {
    const f = await setup(), { s, runId, card } = await f.created();
    f.done(runId);
    const before = card(), view = await f.act(s.id, before, 'make-again');
    const press = view.drawable ? view.interactions.at(-1) : undefined;
    expect(press).toMatchObject({ kind: 'action', action: 'make-again', status: 'done', outcome: { runId: expect.stringMatching(/^[a-f0-9]{8}$/), componentId: expect.any(String) } });
    const again = (press as { outcome: { runId: string; componentId: string } }).outcome;
    await waitFor(() => (f.gen.runs.some((r) => r.id === again.runId) ? true : undefined), 10_000);
    const sent = f.gen.prepared.at(-1)!.studio!.values;
    expect(sent.prompt).toBe('A lighthouse on a basalt cliff at dusk.');
    expect(sent.seed).not.toBe(1234);
    expect(mediaRunOf(f.h.config.dataDir, again.runId)).toBe(s.id);
    const second = f.cardOf(s.id, again.runId);
    expect(second).toMatchObject({ id: again.componentId, origin: { kind: 'service', source: 'person' } });
    expect(body(second).madeBy).toEqual({ by: 'again', from: before.id });
    expect(f.starts).toEqual([]);
  }, 60_000);

  it('never starts ComfyUI or downloads: stopped, a new profile, stopping, starting, none, files missing or not yet listed are refused, nothing started', async () => {
    const f = await setup(), { s, runId, card } = await f.created();
    f.done(runId);
    const refusals: Array<[StudioTarget, RegExp]> = [
      [{ kind: 'start', profile: 'p1', name: 'Stand-in ComfyUI' }, /is not running, and Make again on the card does not start it\. Open Creative Studio/],
      [{ kind: 'new', install: 'inst1' }, /does not start it\. Open Creative Studio/],
      [{ kind: 'stopping', profile: 'p1', name: 'Stand-in ComfyUI' }, /is stopping\. Make again on the card does not start it again/],
      [{ kind: 'starting', profile: 'p1', name: 'Stand-in ComfyUI' }, /is starting\. Click Make again once it runs\./],
      [{ kind: 'none', why: 'No ComfyUI is set up on this PC yet.' }, /No ComfyUI is set up/],
    ];
    for (const [t, words] of refusals) {
      f.setTarget(t);
      await expect(f.act(s.id, card(), 'make-again'), t.kind).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(words) });
      const live = f.cards.live(runId);
      expect(live.again, t.kind).toMatchObject({ ok: false, openStudio: t.kind !== 'starting' });
    }
    expect(f.starts).toEqual([]);
    expect(f.gen.prepared).toHaveLength(1);
    expect(card().drawable && card().interactions).toEqual([]);
  }, 60_000);

  it('running, but ComfyUI has not listed the files yet: not sent from the card', async () => {
    const f = await setup(), s = f.agent(), runId = 'cccc0001';
    f.gen.runs.push({ id: runId, profile: 'p1', profileName: 'Stand-in ComfyUI', install: 'inst1', workflow: Z.id, workflowName: Z.name, state: 'done', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), seconds: 3, limitMin: 30, settings: [], files: [], studio: { recipe: Z.id, recipeName: Z.name, kind: 'image', prompt: 'Listed later.', values: { prompt: 'Listed later.' }, shown: [], requestedAt: new Date().toISOString() } });
    ownMediaRun(f.h.config.dataDir, runId, s.id);
    const c = studioCards(f.h.ctx).place({ sessionId: s.id, item: f.studio.item(runId)!, madeBy: { by: 'agent' } });
    expect(f.cards.live(runId)).toMatchObject({ recipeReady: false, again: { ok: false, openStudio: true } });
    await expect(f.act(s.id, c, 'make-again')).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/has not said that it has every file .* Open Creative Studio/) });
    expect([f.starts, f.gen.prepared]).toEqual([[], []]);
  }, 60_000);

  it('files missing: refused with their names, saying Make again downloads nothing', async () => {
    const f = await setup({ folders: { diffusion_models: ['z_image_turbo_bf16.safetensors'], text_encoders: [], vae: ['ae.safetensors'] } });
    const s = f.agent(), item = await f.studio.create({ recipe: Z.id, values: { prompt: 'Before the listing.' } });
    await waitFor(() => (f.studio.item(item.id)?.state === 'failed' ? true : undefined), 10_000);
    ownMediaRun(f.h.config.dataDir, item.id, s.id);
    const c = studioCards(f.h.ctx).place({ sessionId: s.id, item: f.studio.item(item.id)!, madeBy: { by: 'agent' } });
    expect(f.cards.live(item.id)).toMatchObject({ recipeReady: false, again: { ok: false, openStudio: true, why: expect.stringContaining('qwen_3_4b.safetensors') } });
    await expect(f.act(s.id, c, 'make-again')).rejects.toMatchObject({ message: expect.stringMatching(/qwen_3_4b\.safetensors.*downloads nothing: open Creative Studio/) });
    expect(f.starts).toEqual([]);
  }, 60_000);

  it('paused: refused in the pause\'s words, nothing recorded', async () => {
    const f = await setup(), { s, runId, card } = await f.created();
    f.done(runId);
    await f.studio.listingFor('p1');
    const holding = f.h.ctx.pause.holding.bind(f.h.ctx.pause);
    (f.h.ctx.pause as { holding: () => string | undefined }).holding = () => 'Lattice Aspect is paused.';
    try {
      await expect(f.act(s.id, card(), 'make-again')).rejects.toMatchObject({ code: 'PAUSED', message: 'Lattice Aspect is paused. Nothing was started.' });
    } finally { (f.h.ctx.pause as { holding: () => string | undefined }).holding = holding; }
    expect(card().drawable && card().interactions).toEqual([]);
  }, 60_000);

  it('a run Creative Studio no longer has is made again from its kept record; a shortened or unreadable record is not', async () => {
    const f = await setup(), { s, runId, card } = await f.created();
    f.done(runId);
    await f.studio.listingFor('p1');
    f.gen.removeRun(runId);
    expect(f.cards.live(runId, Z.id)).toMatchObject({ comfy: { state: 'running' }, recipeReady: true, again: { ok: true } });
    expect(f.cards.live(runId, Z.id).item).toBeUndefined();
    const view = await f.act(s.id, card(), 'make-again');
    expect(view.drawable && view.interactions.at(-1)).toMatchObject({ status: 'done' });
    await waitFor(() => (f.gen.prepared.length === 2 ? true : undefined), 10_000);
    expect(f.gen.prepared[1]!.studio!.values.prompt).toBe('A lighthouse on a basalt cliff at dusk.');
    // the kept file changed: not read, so not made again from it
    const evidence = path.join(f.h.config.dataDir, 'managed-components', s.id, 'evidence', `${card().id}.1.json`);
    fs.writeFileSync(evidence, fs.readFileSync(evidence, 'utf8').replace('lighthouse', 'Lighthouse'));
    await expect(f.act(s.id, card(), 'make-again')).rejects.toMatchObject({ message: expect.stringContaining('its kept record could not be read') });
  }, 60_000);
});

describe('Cancel and Share', () => {
  it('Cancel while it is being made; refused once it has ended', async () => {
    const f = await setup(), { s, runId, card } = await f.created();
    const view = await f.act(s.id, card(), 'cancel');
    expect(view.drawable && view.interactions.at(-1)).toMatchObject({ action: 'cancel', status: 'done', outcome: { runId } });
    expect(body(card()).ended).toMatchObject({ state: 'stopped' });
    await expect(f.act(s.id, card(), 'cancel')).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  }, 60_000);

  it('Share: refused through the remote door, refused with no shared project, refused when the file is gone', async () => {
    const f = await setup(), { s, runId, card } = await f.created();
    const file = f.done(runId);
    await expect(f.act(s.id, card(), 'share', undefined, true)).rejects.toMatchObject({ code: 'FORBIDDEN', message: expect.stringContaining('remote access') });
    await expect(f.act(s.id, card(), 'share')).rejects.toMatchObject({ code: 'FORBIDDEN', message: expect.stringContaining('not a shared project on this PC') });
    fs.rmSync(file);
    expect(f.cards.live(runId).item!.files[0]!.missing).toMatch(/not there now/);
    expect(card().drawable && card().interactions).toEqual([]);
  }, 60_000);
});

describe('who may act, and when the module is off', () => {
  it('(review M2) a press acts on the run its own record names: after 200 newer runs elsewhere the card still acts, and its run\'s end still reaches it', async () => {
    const f = await setup(), { s, runId, card } = await f.created(), other = f.agent();
    // the bounded map of which agent started which run forgets this one
    for (let i = 0; i < 201; i++) ownMediaRun(f.h.config.dataDir, `f${String(i).padStart(7, '0')}`, other.id);
    expect(mediaRunOf(f.h.config.dataDir, runId)).toBeUndefined();
    f.done(runId);
    expect(body(card()).ended).toMatchObject({ state: 'done' });
    await f.studio.listingFor('p1');
    const view = await f.act(s.id, card(), 'make-again');
    expect(view.drawable && view.interactions.at(-1)).toMatchObject({ status: 'done' });
    // an agent's own tools still follow only the runs the map says it started
    const looked = await f.use(s, 'media_result', { run_id: runId }, await f.turn(s));
    expect(looked.success).toBe(false);
  }, 60_000);

  it('(review M2) after a restart with the ownership file unwritable, the open card is completed from the cards kept, and still acts', async () => {
    const f = await setup(), { s, runId, card } = await f.created(), other = f.agent();
    const owners = path.join(f.h.config.dataDir, 'local-media', 'agent-runs.json');
    fs.rmSync(owners, { force: true }); fs.mkdirSync(owners, { recursive: true });
    for (let i = 0; i < 201; i++) ownMediaRun(f.h.config.dataDir, `e${String(i).padStart(7, '0')}`, other.id);
    expect(mediaRunOf(f.h.config.dataDir, runId)).toBeUndefined();
    // the run ends while nobody listens (as the run store loads one that was in flight), then the app starts again
    Object.assign(f.gen.runs.find((r) => r.id === runId)!, { state: 'failed', endedAt: new Date().toISOString(), failure: 'Lattice Aspect ended while it ran, and ComfyUI with it; any file it wrote is in its output folder.' });
    f.restart();
    const again = new StudioCards(f.h.ctx);
    expect(again.startPass()).toBe(1);
    expect(body(card()).ended).toMatchObject({ state: 'failed', failure: expect.stringContaining('Lattice Aspect ended while it ran') });
    await f.studio.listingFor('p1');
    const view = await f.act(s.id, card(), 'make-again');
    expect(view.drawable && view.interactions.at(-1)).toMatchObject({ status: 'done' });
  }, 60_000);

  it('Image and video switched off: every action refused in the module\'s words, the read route answers off', async () => {
    const f = await setup(), { s, runId, card } = await f.created();
    f.done(runId);
    const media = f.h.ctx.localMedia;
    f.h.ctx.localMedia = undefined;
    try {
      for (const action of ['make-again', 'share']) await expect(f.act(s.id, card(), action)).rejects.toMatchObject({ code: 'MODULE_OFF' });
    } finally { f.h.ctx.localMedia = media; }
    const off = await setup({ modulesOff: ['local-media'] });
    expect(await call(off.h.app, 'GET', `/api/local-media/studio/results/${runId}`)).toMatchObject({ status: 404, json: { code: 'MODULE_OFF' } });
  }, 60_000);
});

describe('a restart', () => {
  it('keeps the newer model list when an earlier request for different workflows finishes last', async () => {
    const { studio } = await setup();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    // An earlier check for a different set of loaders has no answers for the current recipe.
    vi.spyOn(studio, 'recipes').mockReturnValueOnce([]);
    const calls = vi.spyOn(studio as unknown as { ask(): Promise<{ folders: object; notes: string[] }> }, 'ask')
      .mockImplementationOnce(async () => { await slow; return { folders: {}, notes: ['Previous workflow'] }; });
    const previous = studio.listingFor('p1', true);
    const current = await studio.listingFor('p1', true);
    release();
    expect((await previous)?.notes).toEqual(['Previous workflow']);
    expect(current?.folders).toMatchObject(ALL_Z);
    expect(await studio.listingFor('p1')).toBe(current);
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it('a failed file listing refuses Make again, then an explicit successful check permits one new press', async () => {
    let unavailable = false;
    const f = await setup({ unavailable: () => unavailable }), { s, runId, card } = await f.created();
    f.done(runId);
    unavailable = true;
    const failed = await f.studio.listingFor('p1', true);
    expect(failed?.notes).toContainEqual(expect.stringMatching(/text_encoders.*503/));
    const why = /has not said that it has every file .*text_encoders folder \(HTTP 503\).*Open Creative Studio and choose Check again/;
    expect(f.cards.live(runId, Z.id)).toMatchObject({ recipeReady: false, again: { ok: false, openStudio: true, why: expect.stringMatching(why) } });
    await expect(f.act(s.id, card(), 'make-again')).rejects.toThrow(why);
    expect(card().drawable && card().interactions).toEqual([]);
    expect(f.gen.prepared).toHaveLength(1);
    unavailable = false;
    await f.studio.check();
    expect(f.cards.live(runId, Z.id)).toMatchObject({ recipeReady: true, again: { ok: true } });
    expect(f.gen.prepared).toHaveLength(1);
    const result = await f.act(s.id, card(), 'make-again');
    expect(result.drawable && result.interactions.at(-1)).toMatchObject({ status: 'done' });
    await waitFor(() => (f.gen.prepared.length === 2 ? true : undefined), 10_000);
  }, 60_000);

  it('mid-press: Make again is never repeated; Cancel can be pressed again', async () => {
    const f = await setup(), { s, runId, card } = await f.created();
    f.done(runId);
    const listing = await f.studio.listingFor('p1');
    expect(listing?.folders, listing?.notes.join(' ')).toMatchObject(ALL_Z);
    expect(f.cards.live(runId, Z.id)).toMatchObject({ recipeReady: true, again: { ok: true } });
    (f.managed as unknown as { deps: { componentSeam?: (p: string) => void } }).deps.componentSeam = (p) => { if (p === 'pressed') throw new Error('process died here'); };
    await expect(f.act(s.id, card(), 'make-again', 'press-again01')).rejects.toThrow('process died here');
    const again = f.restart();
    const after = again.component(s.id, card().id);
    expect(after).toMatchObject({ interactions: [{ id: 'press-again01', action: 'make-again', status: 'recorded' }] });
    expect(after.acting).toBeUndefined();
    expect(STUDIO_RESULT.actions!['make-again']!.repeatable).toBe(false);
    await again.actComponent(s.id, after.id, { rev: after.rev, interactionId: 'press-again01', action: 'make-again' });
    expect(f.gen.prepared).toHaveLength(1);
    // Cancel is repeatable: after a restart the person presses again (a new press) and it is done
    expect(STUDIO_RESULT.actions!.cancel!.repeatable).toBe(true);
  }, 60_000);

  it('the start pass completes the open cards kept: from the stored run, or saying Creative Studio no longer has it; one still running is left', async () => {
    const f = await setup(), s = f.agent();
    const mk = (id: string) => { const r: MediaRunRecord = { id, profile: 'p1', profileName: 'Stand-in ComfyUI', install: 'inst1', workflow: Z.id, workflowName: Z.name, state: 'running', startedAt: new Date().toISOString(), limitMin: 30, settings: [], files: [], studio: { recipe: Z.id, recipeName: Z.name, kind: 'image', prompt: 'Left behind.', values: { prompt: 'Left behind.' }, shown: [], requestedAt: new Date().toISOString() } }; f.gen.runs.push(r); return r; };
    const place = (runId: string) => { const item: StudioItem = { id: runId, state: 'running', recipe: Z.id, recipeName: Z.name, kind: 'image', prompt: 'Left behind.', values: {}, shown: [], requestedAt: new Date().toISOString(), files: [] }; return f.cards.place({ sessionId: s.id, item, madeBy: { by: 'agent' } }); };
    const ra = mk('aaaa0001'); mk('aaaa0002');
    const a = place('aaaa0001'), b = place('aaaa0002'), c = place('aaaa0003');
    expect(JSON.parse(fs.readFileSync(path.join(f.h.config.dataDir, 'local-media', 'studio-cards.json'), 'utf8')).open).toHaveLength(3);
    // as the run store loads a run that was in flight: failed, in Lattice Aspect's words (generate.ts load), with no listener told
    Object.assign(ra, { state: 'failed', endedAt: new Date().toISOString(), failure: 'Lattice Aspect ended while it ran, and ComfyUI with it; any file it wrote is in its output folder.' });
    const later = new StudioCards(f.h.ctx);
    expect(later.startPass()).toBe(2);
    expect(body(f.managed.component(s.id, a.id)).ended).toMatchObject({ state: 'failed', failure: expect.stringContaining('Lattice Aspect ended while it ran') });
    expect(f.managed.component(s.id, a.id).evidence).toHaveLength(1);
    expect(body(f.managed.component(s.id, b.id)).ended).toBeUndefined();
    expect(body(f.managed.component(s.id, c.id)).ended).toMatchObject({ state: 'failed', failure: 'Creative Studio no longer has this run, so how it ended is not known.' });
    // it sends nothing, a second pass writes nothing, and only the one still being made is kept open
    expect(f.managed.snapshot(s.id).actions).toEqual([]);
    expect(later.startPass()).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(f.h.config.dataDir, 'local-media', 'studio-cards.json'), 'utf8')).open).toEqual([{ runId: 'aaaa0002', sessionId: s.id, componentId: b.id }]);
  }, 60_000);

  it('(review L7) a pruned run\'s card is completed from its kept record when it has one', async () => {
    const f = await setup(), s = f.agent(), runId = 'dddd0001';
    const item: StudioItem = { id: runId, state: 'done', recipe: Z.id, recipeName: Z.name, kind: 'image', prompt: 'Kept.', values: { prompt: 'Kept.' }, shown: [], requestedAt: new Date().toISOString(), endedAt: new Date().toISOString(), seconds: 9, profileName: 'Main', files: [{ kind: 'image', filename: 'k.png', path: 'C:\\out\\k.png' }] };
    // an open card that kept a record (written by an earlier press) and whose run Creative Studio no longer has
    const c = f.managed.placeComponent({ sessionId: s.id, type: 'studio-result', body: studioBodyOf({ ...item, state: 'running' }, { by: 'agent' }), evidence: { kind: 'studio-run', value: studioEvidenceOf(item) } });
    (f.cards as unknown as { noteOpen(c: object): void }).noteOpen({ runId, sessionId: s.id, componentId: c.id });
    expect(f.cards.startPass()).toBe(1);
    expect(body(f.managed.component(s.id, c.id)).ended).toMatchObject({ state: 'done', seconds: 9, profileName: 'Main', path: 'C:\\out\\k.png' });
  }, 60_000);

  it('(review L6) an attempt being got ready is watched for as long as it is, never dropped by the clock; the watch stops when the service seals', async () => {
    const f = await setup({ settledNever: true }), s = f.agent();
    f.setTarget({ kind: 'starting', profile: 'p1', name: 'Stand-in ComfyUI' });
    const item = await f.studio.create({ recipe: Z.id, values: { prompt: 'Slow to start.' } });
    ownMediaRun(f.h.config.dataDir, item.id, s.id);
    f.cards.place({ sessionId: s.id, item, madeBy: { by: 'agent' } });
    for (let i = 0; i < 3; i++) f.cards.check();
    expect(f.cards.watching()).toBe(1);
    await f.managed.shutdown();
    f.cards.check();
    expect(f.cards.watching()).toBe(0);
  }, 60_000);
});

describe('the read route and the kept record', () => {
  it('reports a timed-out file listing until Check again succeeds, even when the run finished', async () => {
    const f = await setup();
    const request = globalThis.fetch;
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (String(input).endsWith('/models/text_encoders')) throw new DOMException('Stand-in timeout', 'TimeoutError');
      return request(input, init);
    });
    const started = await f.created().finally(() => transport.mockRestore());
    f.done(started.runId);
    const listing = await f.studio.listingFor('p1');
    expect(listing?.notes).toContainEqual(expect.stringMatching(/text_encoders.*no answer within 5 s/));
    const read = async () => (await call(f.h.app, 'GET', `/api/local-media/studio/results/${started.runId}`)).json;
    expect(await read()).toMatchObject({ item: { state: 'done' }, recipeReady: false, again: { ok: false, openStudio: true } });
    await f.studio.check();
    expect(await read()).toMatchObject({ item: { state: 'done' }, recipeReady: true, again: { ok: true } });
  }, 60_000);


  it('GET /api/local-media/studio/results/:id answers the run, the ComfyUI, its recipe\'s files and Make again', async () => {
    const f = await setup(), { runId } = await f.created();
    f.done(runId);
    const listing = await f.studio.listingFor('p1');
    expect(listing?.notes.filter(note => note.includes('no answer within'))).toEqual([]);
    const got = await call(f.h.app, 'GET', `/api/local-media/studio/results/${runId}`);
    expect(got.status).toBe(200);
    const live = got.json as StudioResultLive;
    expect(live).toMatchObject({ item: { id: runId, state: 'done' }, comfy: { state: 'running', profile: 'Stand-in ComfyUI' }, recipeReady: true, again: { ok: true } });
    expect(Object.keys(live).sort()).toEqual(['again', 'comfy', 'item', 'recipeReady', 'share']);
    // Share (review L8): offered only for a conversation of a shared project here, never through the remote door
    expect(live.share).toEqual({ ok: false, why: 'This conversation\'s project is not a shared project on this PC.' });
    expect(f.cards.live(runId, undefined, { door: true }).share).toMatchObject({ ok: false, why: expect.stringContaining('remote access') });
    expect((await call(f.h.app, 'GET', '/api/local-media/studio/results/ffffffff')).json).toMatchObject({ recipeReady: false, again: { ok: false } });
    expect((await call(f.h.app, 'GET', '/api/local-media/studio/results/..%2Fx')).status).toBe(404);
  }, 60_000);

  it('the kept record holds the prompt to 6,000 and ComfyUI\'s words to 1,500, cut further over the cap, else none', () => {
    const item: StudioItem = { id: 'bbbb0001', state: 'failed', recipe: Z.id, recipeName: Z.name, kind: 'image', prompt: 'p'.repeat(6_000), values: { prompt: 'p'.repeat(6_000) }, shown: [], requestedAt: new Date().toISOString(), failure: `KSampler (node 9) failed: ${'w'.repeat(3_000)}`, files: [] };
    const e = studioEvidenceOf(item)!;
    expect([e.prompt.length, e.comfyui!.length, e.cut]).toEqual([6_000, 1_500, undefined]);
    const small = studioEvidenceOf(item, 8_000)!;
    expect([small.prompt.length, small.comfyui!.length, small.cut]).toEqual([1_000, 300, true]);
    expect(studioEvidenceOf(item, 1_000)).toBeUndefined();
  });
});

describe('review findings: the state changing under a press, rewritten words, a follow-up that fails', () => {
  it('precheck passes, then ComfyUI stops (or another run starts) before the run: refused, and Create is never called', async () => {
    const f = await setup(), { s, runId, card } = await f.created();
    f.done(runId);
    await f.studio.listingFor('p1');
    const create = f.studio.create.bind(f.studio);
    let calls = 0;
    (f.studio as { create: typeof create }).create = (...a) => { calls++; return create(...a); };
    const seam = (f.managed as unknown as { deps: { componentSeam?: (p: string) => void } }).deps;
    seam.componentSeam = (p) => { if (p === 'checked') f.setTarget({ kind: 'start', profile: 'p1', name: 'Stand-in ComfyUI' }); };
    const stopped = await f.act(s.id, card(), 'make-again');
    expect(stopped.drawable && stopped.interactions.at(-1)).toMatchObject({ status: 'refused', reason: expect.stringContaining('is not running') });
    f.setTarget({ kind: 'running', profile: 'p1', name: 'Stand-in ComfyUI' });
    seam.componentSeam = (p) => { if (p === 'checked') void create({ recipe: Z.id, values: { prompt: 'Someone else\'s, just now.' } }); };
    const busy = await f.act(s.id, card(), 'make-again');
    expect(busy.drawable && busy.interactions.at(-1)).toMatchObject({ status: 'refused', reason: 'Creative Studio is already making something. Wait for it to finish, or cancel it.' });
    seam.componentSeam = undefined;
    expect([calls, f.starts.length]).toEqual([0, 0]);
  }, 60_000);

  it('(review L4) a kept record whose words the service changed is not made again', async () => {
    const f = await setup(), secret = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', { s, runId, card } = await f.created(undefined, `A poster that says ${secret}`);
    f.done(runId);
    await f.studio.listingFor('p1');
    expect((f.managed.componentEvidence(s.id, card().id, 1).value as StudioRunEvidence).rewritten).toBe(true);
    f.gen.removeRun(runId);
    await expect(f.act(s.id, card(), 'make-again')).rejects.toMatchObject({ message: expect.stringContaining('holds changed words') });
  }, 60_000);

  it('(review L5) once Create has a run, the press is done with it even when its card cannot be shown', async () => {
    const f = await setup(), { s, runId, card } = await f.created();
    f.done(runId);
    await f.studio.listingFor('p1');
    const place = f.managed.placeComponent.bind(f.managed);
    (f.managed as { placeComponent: typeof place }).placeComponent = () => { throw coded('Nothing was shown: the journal is sealed.', 'UNAVAILABLE'); };
    const view = await f.act(s.id, card(), 'make-again');
    (f.managed as { placeComponent: typeof place }).placeComponent = place;
    const press = view.drawable ? view.interactions.at(-1) : undefined;
    expect(press).toMatchObject({ status: 'done', outcome: { runId: expect.stringMatching(/^[a-f0-9]{8}$/), problem: expect.stringContaining('its card was not shown (Nothing was shown: the journal is sealed.)') } });
    expect((press as { outcome: Record<string, unknown> }).outcome.componentId).toBeUndefined();
  }, 60_000);
});

describe('measured', () => {
  it('the line media_create\'s result gains, in each shape a runtime is handed the result', () => {
    const line = `Shown to the person as Creative Studio result ${'1a2b3c4d'}.`, fallback = 'Not shown to the person as a card (Nothing was shown: this conversation already holds 500, as many as one may.); the run goes ahead.';
    const base = { run_id: 'abcdef12', state: 'preparing' }, text = (o: object) => JSON.stringify(o);
    const added = (wrap: (t: string) => string) => Buffer.byteLength(wrap(text({ ...base, card: line }))) - Buffer.byteLength(wrap(text(base)));
    // the tool's own text (the tool bridge's route and Local · Strata's message carry it as a JSON string; Claude's MCP
    // result and Codex's dynamic tool answer carry it as a text item, a JSON string too)
    const raw = added((t) => t), claude = added((t) => JSON.stringify({ content: [{ type: 'text', text: t }] })), codex = added((t) => JSON.stringify({ contentItems: [{ type: 'inputText', text: t }], success: true })), bridge = added((t) => JSON.stringify({ text: t })), strata = added((t) => JSON.stringify({ role: 'tool', tool_call_id: 'c', content: t }));
    console.log(`media_create card line: ${raw} bytes in the tool's text; Claude ${claude}, Codex ${codex}, tool bridge ${bridge}, Local · Strata ${strata}; the fallback line ${Buffer.byteLength(fallback)} bytes`);
    expect(raw).toBeLessThanOrEqual(80);
    for (const n of [claude, codex, bridge, strata]) expect(n).toBeLessThanOrEqual(90);
  });
});
