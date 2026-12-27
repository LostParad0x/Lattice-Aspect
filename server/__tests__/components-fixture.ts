import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { submitLikeARuntime, testApp, waitFor } from './helpers.js';
import { QUESTION, componentPointerOf, questionRequest, type ComponentRecord } from '../../shared/components.js';
import { STUDIO_RESULT, type StudioResultBody } from '../../shared/components-studio.js';
import type { ComponentActionPort, ComponentActionResult, ComponentPrecheck, ComponentPress, ComponentSnapshot } from '../agents/managed/component-actions.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { ManagedEvent } from '../../shared/unified.js';

// What the component tests share (2026-11-25, docs/COMPONENTS.md): a whole question record made the way the service makes
// one, without a turn; a file's bytes as a fingerprint, so a test can say a file was left exactly as it was; and the app
// with a stand-in runtime whose turn stays open until the test ends it (nothing real is started).

export type TurnCall = { spec: RuntimeSpec; sink: RuntimeSink; submitted: Promise<boolean>; finish(r: Awaited<RuntimeHandle['done']>): void };
/** A stand-in runtime: submits as every real adapter does, then waits for the test's finish(). */
export class Turns implements RuntimeAdapter {
  id = 'turns'; calls: TurnCall[] = [];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; }), exited = new Promise<void>((r) => { exit = r; });
    sink.process?.({ pid: 700900 + this.calls.length, createdAt: `1337000000000009${String(this.calls.length).padStart(2, '0')}`, executable: 'C:\\synthetic\\runtime.exe' });
    const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? `native-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); });
    this.calls.push({ spec, sink, submitted, finish: (r) => { finish(r); exit(); } });
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'fixture'; } };
  }
}

/**
 * The app as composed (its own turnTools hand show_question), its managed service on the stand-in runtime. With a vault (the
 * default), every agent has the vault's reading tools, after which show_question is handed (app.ts: every ordinary turn);
 * vault false: an agent has none of the app's other tools, so show_question alone.
 */
export function componentsApp(cleanup: Array<() => unknown>, opts: { vault?: boolean } = {}) {
  // Image and video and Local models off: their tools are their own tests' (local-agent-tools.test.ts)
  const vault = opts.vault !== false;
  const h = testApp({ modulesOff: ['local-media', 'local-models'], ...(vault ? { vault: true, vaultFiles: { '00 - Start Here/Home.md': '# Home\n\nStart here.\n' } } : {}) });
  if (vault) h.config.vault = { ...h.config.vault!, contextPack: false };
  void h.ctx.rooms.stop();
  const managed = h.ctx.agents.managed!, turns = new Turns();
  const deps = (managed as unknown as { deps: Record<string, unknown> }).deps;
  deps.adapters = { claude: turns, codex: turns, grok: turns }; deps.checkWriter = async () => undefined; deps.inspectProcess = async () => ({ state: 'gone' });
  cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
  const agent = (provider: 'claude' | 'codex' | 'grok' = 'claude') => managed.create({ provider, idempotencyKey: randomUUID(), config: { model: provider === 'grok' ? 'grok-4.6' : 'm', policy: 'review', trustRuntime: true } });
  /** One turn of the agent, left running: its tools are what the turn was handed. */
  const start = async (id: string, text = 'Plan the storage.') => {
    const n = turns.calls.length;
    await managed.send(id, { idempotencyKey: randomUUID(), text });
    await waitFor(() => (turns.calls.length === n + 1 ? true : undefined), 10_000);
    const call = turns.calls[n]!; await call.submitted; return call;
  };
  const ask = (call: TurnCall, args: unknown) => call.spec.hostTools!.call('show_question', args, { callId: `${call.spec.actionId}:${randomUUID().slice(0, 8)}`, nativeTurnId: call.spec.actionId });
  /** Ends a turn once its input went in (a turn ended before that is one whose delivery is unknown, as a real one would be). */
  const finish = async (id: string, call: TurnCall) => { await call.submitted; call.finish({ state: 'finished' }); await waitFor(() => (managed.get(id).execution === 'finished' ? true : undefined), 10_000); };
  const pointers = (id: string, events: readonly ManagedEvent[] = h.ctx.orchestration.store.managedHistory.events) => events.filter((e) => e.sessionId === id && componentPointerOf(e.detail));
  /** The conversation's events as the journal holds them. */
  const events = (id: string) => h.ctx.orchestration.store.managedHistory.events.filter((e) => e.sessionId === id);
  /** Waits until nothing the service queued for the journal is left unwritten. */
  const flushed = () => waitFor(() => ((managed as unknown as { pendingEvents: unknown[] }).pendingEvents.length === 0 ? true : undefined));
  return { ...h, managed, turns, deps, agent, start, ask, finish, pointers, events, flushed };
}

export const QUESTION_ASK = { question: 'Which database should the service use?', options: [{ label: 'Postgres', detail: 'What production runs' }, { label: 'SQLite' }, { label: 'Both' }] };

/** A whole open question of one conversation, as createComponent records it (rev 1, sources from the type). */
export function questionRecord(sessionId: string, over: Partial<ComponentRecord> = {}, ask: unknown = QUESTION_ASK): ComponentRecord {
  const at = new Date().toISOString(), body = QUESTION.build(questionRequest.parse(ask));
  const r: ComponentRecord = { schema: 1, id: randomUUID(), type: 'question', v: 1, rev: 1, sessionId, origin: { kind: 'agent', sessionId, actionId: randomUUID(), callId: 'fixture:call', tool: 'show_question', provider: 'claude' }, state: 'open', createdAt: at, updatedAt: at, body, sources: { ...QUESTION.sources }, refs: [], interactions: [], text: '', speech: '', ...over };
  return { ...r, text: QUESTION.text(r), speech: QUESTION.speech(r) };
}

/** A Studio result's body as the Studio side would build it (Phase 2): a run of a stand-in recipe, ended done unless told. */
export function studioBody(over: Partial<StudioResultBody> = {}): StudioResultBody {
  return { runId: '3fa2c1d0', recipe: 'stand-in-image', recipeName: 'Stand-in H3', kind: 'image', requestedAt: '2026-11-25T14:02:00.000Z', prompt: 'A lighthouse at dusk, long exposure.', settings: [{ label: 'Steps', value: '30' }, { label: 'Seed', value: '1234' }], madeBy: { by: 'agent' },
    ended: { state: 'done', endedAt: '2026-11-25T14:02:42.000Z', seconds: 42, profileName: 'Stand-in ComfyUI', path: 'C:\\stand-in\\studio\\3fa2c1d0_00001_.png' }, ...over };
}

/** A whole Studio result record of one conversation, as placeComponent makes one from the service (rev 1). */
export function studioRecord(sessionId: string, over: Partial<ComponentRecord> = {}, body: StudioResultBody = studioBody()): ComponentRecord {
  const at = new Date().toISOString();
  const r: ComponentRecord = { schema: 1, id: randomUUID(), type: 'studio-result', v: 1, rev: 1, sessionId, origin: { kind: 'service', source: 'lattice' }, state: 'open', createdAt: at, updatedAt: at, body, sources: { ...STUDIO_RESULT.sources }, refs: STUDIO_RESULT.refs!(body), interactions: [], text: '', speech: '', ...over };
  return { ...r, text: STUDIO_RESULT.text(r), speech: STUDIO_RESULT.speech(r) };
}

/**
 * A stand-in action port (Phase 2): records every call with the record it was handed, answers precheck and run as the test
 * says, and can hold a run open until the test releases it. Nothing real is reached: no Creative Studio, ComfyUI or GPU.
 */
export class StandInPort implements ComponentActionPort {
  calls: Array<{ phase: 'precheck' | 'run'; action: string; door: boolean; record: ComponentRecord; kept: ReturnType<ComponentPress['kept']> }> = [];
  pre: (p: ComponentPress) => ComponentPrecheck | Promise<ComponentPrecheck> = () => ({ ok: true });
  result: (p: ComponentPress) => Promise<ComponentActionResult> = async () => ({ status: 'done', outcome: { runId: 'abcdef12' } });
  liveValue: ComponentSnapshot | undefined;
  precheck(p: ComponentPress) { this.calls.push({ phase: 'precheck', action: p.action, door: p.place.door, record: structuredClone(p.record), kept: p.kept() }); return this.pre(p); }
  run(p: ComponentPress) { this.calls.push({ phase: 'run', action: p.action, door: p.place.door, record: structuredClone(p.record), kept: p.kept() }); return this.result(p); }
  live() { return this.liveValue; }
  runs(action?: string) { return this.calls.filter((c) => c.phase === 'run' && (!action || c.action === action)); }
  /** The next run waits until the returned release is called (two windows, a double press). */
  hold(): () => void {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; }), then = this.result;
    this.result = async (p) => { await gate; return then(p); };
    return release;
  }
}

/** A file's bytes as a SHA-256, or 'missing'. */
export const fingerprint = (file: string): string => (fs.existsSync(file) ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : 'missing');
