import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
// The repository look is answered at once here (as in the other files that run every runtime): what this file checks is when
// the checks run and what a refusal leaves behind, with the writer check standing for every check that guards input.
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined }));
import { ManagedSessions } from '../agents/managed/service.js';
import { ClaudeManagedAdapter } from '../agents/managed/claude.js';
import { CodexManagedAdapter } from '../agents/managed/codex.js';
import { GrokManagedAdapter } from '../agents/managed/grok.js';
import { AntigravityManagedAdapter } from '../agents/managed/antigravity.js';
import { NEBULA_DENY, type AntigravityPaths } from '../agents/managed/antigravity-settings.js';
import { LocalManagedAdapter } from '../agents/managed/local.js';
import { RuntimeNotStarted, type RuntimeAdapter, type RuntimeHandle, type RuntimeSink, type RuntimeSpec } from '../agents/managed/contract.js';
import { ACTION_BY_NAME, type ActionEnv } from '../voice/actions.js';
import { permissionOptions, type AccessMode } from '../../shared/access.js';
import { timingLine } from '../../shared/timing.js';
import type { Backend, ManagedConfig } from '../../shared/unified.js';
import { coded } from '../lib/http.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { startStandIn, STANDIN_MODEL, type StandIn } from './local-standin.js';
import { AGY_HELP } from './fixtures/cli-help.js';
import { call, createApp, testApp, tmpDir, waitFor } from './helpers.js';
import { runtimeJobs } from '../agents/managed/runtime-job.js';
import { STARTER, starterOn, type StarterRuntime } from '../agents/managed/runtime-starter.js';

/**
 * Send speed, package B (2026-11-12): the send is answered once it is recorded and journaled, and the checks that guard a
 * turn's input run beside its runtime's start and are joined before anything is submitted. What must hold, on every runtime:
 * no input reaches a runtime until every check has passed, custody is reserved before a process is owned, and a refused turn
 * leaves no process behind, its custody released as never submitted and the send recorded with the refusal's reason.
 * Stand-ins only (fixtures/, the Claude and Codex fixture runtime, the stand-in Strata server); no real CLI is started.
 */
const FIXTURES = path.join(__dirname, 'fixtures');
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } } });
let standin: StandIn;
beforeAll(async () => { standin = await startStandIn(); });
afterAll(async () => { await standin?.close(); });

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const lines = (file: string): any[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const policy = { requested: 'review' as const, version: 'speed-test/1', runtime: {}, enforcement: ['stand-in'], limitations: ['not a real provider'], observedAt: new Date().toISOString(), verified: 'fixture-tested' as const };

/** A scripted runtime that keeps the sink's contract as every real adapter does: its start, ready, then beforeSubmit, and
 * only then the submission and the input. gate: held before ready (a slow runtime start); hold: held before its result. */
class Scripted implements RuntimeAdapter {
  id = 'speed-scripted';
  inputs: string[] = [];
  starts = 0;
  gate?: Promise<void>;
  hold?: Promise<void>;
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.starts++;
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    const gate = this.gate, hold = this.hold;
    void (async () => {
      sink.stage?.('preflight');
      if (gate) await gate;
      sink.stamp?.('initialized');
      sink.binding(spec.nativeId ?? `native-${spec.osId}`, policy);
      sink.stage?.('ready');
      try { await sink.beforeSubmit?.(); } catch (error) { finish({ state: 'failed', error: (error as Error).message }); return; }
      sink.stage?.('submission-begun'); this.inputs.push(spec.text);
      sink.acknowledged(`turn-${spec.actionId}`);
      sink.event({ kind: 'text', text: 'A reply.', itemId: 'm1' });
      if (hold) await hold;
      setTimeout(() => finish({ state: 'finished' }), 5);
    })();
    return { generation: spec.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative', interrupt: async () => { finish({ state: 'interrupted' }); return 'stand-in'; }, close: async () => { finish({ state: 'unknown' }); } };
  }
}

function app(adapter: RuntimeAdapter, checkWriter: () => Promise<void> = async () => undefined, extra: Record<string, unknown> = {}) {
  const h = testApp(); void h.ctx.rooms.stop();
  const deps = { config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: adapter, codex: adapter, grok: adapter, cursor: adapter, antigravity: adapter, local: adapter }, checkWriter: () => checkWriter(), ...extra };
  const managed = new ManagedSessions(deps as never); h.ctx.agents.managed = managed;
  cleanup.push(async () => { await managed.shutdown(); managed.detachForQuit(false); });
  const create = (provider: Backend = 'claude', config: Partial<ManagedConfig> = {}) => managed.create({ idempotencyKey: randomUUID(), provider, title: 'Speed', config: { model: 'fixture-model', policy: 'review', trustRuntime: true, ...config } as ManagedConfig });
  return { ...h, managed, deps, create, server: createApp(h.ctx), headers: { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken } };
}
const barrier = () => { let open!: () => void; const opened = new Promise<void>((r) => { open = r; }); return { opened, open }; };

describe('the send is answered once it is recorded and journaled (POST /api/managed/sessions/:id/send)', () => {
  it('answers with the recorded message while its launch goes on; a refusal found there is recorded on the message, its text kept', async () => {
    const writer = barrier(), runtime = new Scripted();
    let refuse = false;
    const h = app(runtime, async () => { await writer.opened; if (refuse) throw coded('Claude writer ownership cannot be checked. No continuation was sent.', 'UNAVAILABLE'); });
    const s = h.create();
    const draft = await call(h.server, 'GET', `/api/managed/sessions/${s.id}/draft`);
    await call(h.server, 'PUT', `/api/managed/sessions/${s.id}/draft`, { text: 'Look at the failing test.', version: draft.json.version }, h.headers);
    const saved = await call(h.server, 'GET', `/api/managed/sessions/${s.id}/draft`);
    const answer = await call(h.server, 'POST', `/api/managed/sessions/${s.id}/send`, { idempotencyKey: 'speed-first', text: 'Look at the failing test.', draftVersion: saved.json.version }, h.headers);
    expect(answer.status).toBe(200);
    // recorded and journaled, not yet launched: the runtime's start is asked beside the checks, the checks still wait
    expect(answer.json.delivery).toBe('pending');
    expect(answer.json.draft.text).toBe('');
    const journaled = h.managed.snapshot(s.id).events.find((e) => e.kind === 'user');
    expect(journaled?.text).toBe('Look at the failing test.');
    expect(answer.json.timing.journaled).toBeGreaterThanOrEqual(0);
    expect(answer.json.timing.accepted).toBeLessThanOrEqual(0);
    // the same request again (a transport retry) is the same message
    const again = await call(h.server, 'POST', `/api/managed/sessions/${s.id}/send`, { idempotencyKey: 'speed-first', text: 'Look at the failing test.', draftVersion: saved.json.version }, h.headers);
    expect(again.json.id).toBe(answer.json.id);
    // the runtime started beside the checks, and got nothing while they waited
    await waitFor(() => runtime.starts === 1 || undefined);
    await new Promise((r) => setTimeout(r, 50));
    expect(runtime.inputs).toEqual([]);
    refuse = true; writer.open();
    const action = await waitFor(() => { const a = h.managed.snapshot(s.id).actions.find((x) => x.id === answer.json.id); return a?.delivery === 'failed' && h.managed.custody.get(s.id)?.state === 'released' ? a : undefined; });
    expect(action.error).toBe('Claude writer ownership cannot be checked. No continuation was sent.');
    expect(action.text).toBe('Look at the failing test.');
    expect(h.managed.get(s.id)).toMatchObject({ execution: 'failed', error: 'Claude writer ownership cannot be checked. No continuation was sent.' });
    expect(h.managed.custody.get(s.id)).toMatchObject({ state: 'released', submitted: false });
    expect(runtime.inputs).toEqual([]);
  });

  it('refusals known at once stay in the answer: a full queue, and a message held by the pause says so', async () => {
    const runtime = new Scripted(), slow = barrier(); runtime.gate = slow.opened;
    const pause = { held: undefined as string | undefined };
    const h = app(runtime, async () => undefined, { pause: { holding: () => pause.held } });
    const s = h.create();
    const send = (n: number) => call(h.server, 'POST', `/api/managed/sessions/${s.id}/send`, { idempotencyKey: `speed-q-${n}`, text: `Message ${n}` }, h.headers);
    expect((await send(0)).status).toBe(200);
    await waitFor(() => runtime.starts === 1 || undefined);
    for (let n = 1; n <= 8; n++) expect((await send(n)).json.delivery).toBe('pending');
    const ninth = await send(9);
    expect(ninth.status).not.toBe(200);
    expect(ninth.json.error).toBe('Too many messages are waiting in this conversation. Let one go through or cancel one first.');
    slow.open();
    // the pause: a send to an idle agent is kept, and its answer says why
    const other = h.create(); pause.held = 'Paused by you.';
    const paused = await call(h.server, 'POST', `/api/managed/sessions/${other.id}/send`, { idempotencyKey: 'speed-paused', text: 'Later.' }, h.headers);
    expect(paused.json).toMatchObject({ delivery: 'pending', failureCode: 'PAUSED' });
    expect(paused.json.error).toMatch(/^Paused by you\. This message is kept and is sent when the pause is released\.$/);
  });
});

describe('every other caller (send without answer: rooms, the Orchestrator, the gateway, handoffs) with the checks beside the start', () => {
  it('send() answers once the runtime is asked to start with custody reserved; a check that refuses later fails the turn with its reason and cancels what was queued behind it', async () => {
    const writer = barrier(), runtime = new Scripted();
    const h = app(runtime, async () => { await writer.opened; throw coded('Other agents look like they are changing files in this repository.', 'EXTERNAL_WRITERS'); });
    const s = h.create('codex');
    const first = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'First.' });
    expect(first.delivery).toBe('transmitting');
    expect(runtime.starts).toBe(1);
    expect(h.managed.custody.get(s.id)).toMatchObject({ state: 'reserved', actionId: first.id, submitted: false });
    const second = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Second.' });
    expect(second.delivery).toBe('pending');
    writer.open();
    await waitFor(() => (first.delivery === 'failed' && second.delivery === 'cancelled') || undefined);
    expect(first.error).toBe('Other agents look like they are changing files in this repository.');
    expect(second.error).toBe('An earlier launch failed before transmission. Text retained; review and retry deliberately.');
    expect(runtime.inputs).toEqual([]);
    expect(runtime.starts).toBe(1);
  });

  it('a check that finds the session held elsewhere (CONFLICT) holds the message, leaves the conversation as it was, and lets the next one start', async () => {
    const runtime = new Scripted();
    let conflict = true;
    const h = app(runtime, async () => { if (conflict) { conflict = false; throw coded('The native session is open in another runtime. Managed continuation refused.', 'CONFLICT'); } });
    const s = h.create('claude');
    const held = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Held.' });
    const next = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Next.' });
    await waitFor(() => (held.delivery === 'held' && runtime.inputs.length === 1) || undefined);
    expect(held.error).toBe('The native session is open in another runtime. Managed continuation refused.');
    expect(runtime.inputs).toEqual(['Next.']);
    await waitFor(() => h.managed.get(s.id).execution === 'finished' || undefined);
    expect(next.delivery).toBe('acknowledged');
  });
});

describe('the checks beside the start keep what they did before it', () => {
  it('a repository that cannot be looked at is tried again in place while the runtime waits, then held with the reason, and the owner\'s Retry sends it', async () => {
    const runtime = new Scripted();
    let failures = 0, give = 2;
    const h = app(runtime, async () => { if (failures < give) { failures++; throw coded('Repository observation deadline exceeded; retry this unchanged intent when the repository is available.', 'EVIDENCE_UNAVAILABLE'); } }, { observationRetry: { firstMs: 10, maxMs: 20, tries: 2 } });
    const s = h.create();
    // two failures, then an answer: tried again in place (nothing restarted), and sent
    const passed = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'After two tries.' });
    await waitFor(() => (passed.delivery === 'acknowledged' && h.managed.get(s.id).execution === 'finished') || undefined);
    expect(runtime.starts).toBe(1); expect(runtime.inputs).toEqual(['After two tries.']);
    expect(passed.failureCode).toBeUndefined();
    await waitFor(() => h.managed.custody.get(s.id)?.state === 'released' || undefined);
    // no answer within the tries: held with the reason, nothing sent, and the owner's Retry starts it again
    failures = 0; give = 3;
    const held = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Never answered.' });
    await waitFor(() => (held.delivery === 'held' && h.managed.custody.get(s.id)?.state === 'released') || undefined);
    expect(held.failureCode).toBe('EVIDENCE_UNAVAILABLE');
    expect(held.error).toMatch(/^Lattice Aspect could not look at this repository before the turn: 3 tries over \d+ s got no answer \(.*\)\. Nothing was sent\. Press Retry when the repository can be read\.$/);
    expect(held.refusedBeforeInput).toBe(true);
    expect(runtime.inputs).toEqual(['After two tries.']);
    expect(h.managed.custody.get(s.id)).toMatchObject({ actionId: held.id, submitted: false });
    failures = 3;
    h.managed.retryHeld(held.id);
    await waitFor(() => (held.delivery === 'acknowledged' && runtime.inputs.length === 2) || undefined);
    expect(runtime.inputs).toEqual(['After two tries.', 'Never answered.']);
    expect(held.refusedBeforeInput).toBeUndefined();
  });

  it('a Retry pressed while the refused runtime is still being closed is kept: the send starts again once it has closed, its stage times its own, and nothing late from the refused start touches it', async () => {
    const runtime = new Scripted(), start = runtime.start.bind(runtime), closed = barrier(), slow = barrier(), result = barrier();
    let delayClose = true, firstSink: RuntimeSink | undefined;
    // the first runtime is still starting when its check refuses, and its close takes a while
    runtime.start = (spec, sink) => { firstSink ??= sink; const handle = start(spec, sink); return { ...handle, close: async () => { if (delayClose) { delayClose = false; await closed.opened; } return handle.close(); } }; };
    runtime.gate = slow.opened;
    let failures = 0;
    const h = app(runtime, async () => { if (failures < 3) { failures++; throw coded('Repository observation deadline exceeded; retry this unchanged intent when the repository is available.', 'EVIDENCE_UNAVAILABLE'); } }, { observationRetry: { firstMs: 10, maxMs: 20, tries: 2 } });
    const s = h.create();
    const held = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Retried at once.' });
    await waitFor(() => (held.delivery === 'held' && held.refusedBeforeInput === true) || undefined);
    // recorded as held at once, while its runtime is still being closed
    expect(h.managed.custody.get(s.id)).toMatchObject({ actionId: held.id, submitted: false });
    expect(h.managed.custody.get(s.id)?.state).not.toBe('released');
    runtime.gate = undefined; runtime.hold = result.opened;
    const pressedAt = Date.now() - Date.parse(held.createdAt);
    expect(h.managed.retryHeld(held.id).delivery).toBe('pending');
    closed.open();
    await waitFor(() => (held.delivery === 'acknowledged' && runtime.inputs.length === 1) || undefined);
    // a late beforeSubmit from the refused start (whose checks refused long ago) is refused again and changes nothing of
    // the start running now
    await expect(firstSink!.beforeSubmit!()).rejects.toThrow(/could not look at this repository/);
    expect(held).toMatchObject({ delivery: 'acknowledged', stage: 'acknowledged' });
    expect(held.failureCode).toBeUndefined();
    result.open();
    await waitFor(() => (h.managed.get(s.id).execution === 'finished' && h.managed.custody.get(s.id)?.state === 'released') || undefined);
    expect(held.delivery).toBe('acknowledged'); expect(held.failureCode).toBeUndefined();
    expect(runtime.starts).toBe(2);
    expect(runtime.inputs).toEqual(['Retried at once.']);
    // the stage times are the retried attempt's, not the refused one's
    expect(held.timing?.launch).toBeGreaterThanOrEqual(pressedAt);
    expect(held.timing?.start).toBeGreaterThanOrEqual(pressedAt);
    // (the first runtime stays parked before its ready: it was closed, and opening its gate now would only throw there)
  });

  it('a copy of the notes that cannot be taken ends that start with nothing sent and starts the send again without direct writes, saying why', async () => {
    const specs: RuntimeSpec[] = [], runtime = new Scripted(), start = runtime.start.bind(runtime);
    runtime.start = (spec, sink) => { specs.push(spec); return start(spec, sink); };
    let copies = 0;
    const directWrites = { ready: () => true, begin: async () => { copies++; await new Promise((r) => setTimeout(r, 20)); throw new Error('the history store is full'); }, end: async () => [], noteWriter: () => undefined };
    const trust = { readsWholeVault: () => true, writesVaultDirectly: () => true, agent: (s: { id: string }) => ({ kind: 'agent', id: s.id }), recordHandOver: () => undefined };
    const h = app(runtime, async () => undefined, { directWrites, trust });
    h.config.vaultPath = tmpDir('aos-speed-vault-');
    const s = h.create('claude', { access: 'standard', approvals: 'trusted', network: 'on', policy: 'workspace', role: 'edit' });
    const sent = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Update my notes.' });
    await waitFor(() => (sent.delivery === 'acknowledged' && h.managed.get(s.id).execution === 'finished') || undefined);
    // the first start had direct writes and got nothing; the second had none, and its text says the notes are read only
    expect(copies).toBe(1);
    expect(specs).toHaveLength(2);
    expect(specs[0]!.vaultWrite).toMatchObject({ path: h.config.vaultPath });
    expect(specs[1]!.vaultWrite).toBeUndefined();
    expect(runtime.inputs).toEqual([specs[1]!.text]);
    expect(specs[1]!.text).not.toMatch(/change them directly/);
    expect(h.managed.snapshot(s.id).events.some((e) => e.kind === 'diagnostic' && /could not take a copy of your notes before this turn \(the history store is full\)/.test(e.text))).toBe(true);
  });
});

describe('stage times', () => {
  it('are kept on the action in order, said in one line in the turn\'s activity, and survive its archive', async () => {
    const runtime = new Scripted();
    const h = app(runtime, async () => { await new Promise((r) => setTimeout(r, 30)); });
    const s = h.create();
    const sent = await h.managed.send(s.id, { idempotencyKey: 'timed', text: 'Timed.' });
    await waitFor(() => (h.managed.get(s.id).execution === 'finished' && h.managed.custody.get(s.id)?.state === 'released') || undefined);
    const t = h.managed.snapshot(s.id).actions.find((a) => a.id === sent.id)!.timing!;
    const order = ['journaled', 'launch', 'admitted', 'custody', 'start', 'initialized', 'ready', 'joined', 'submitted', 'acknowledged', 'output', 'text', 'ended'];
    for (const k of order) expect(typeof t[k], k).toBe('number');
    for (let i = 1; i < order.length; i++) expect(t[order[i]!] as number, `${order[i - 1]} before ${order[i]}`).toBeGreaterThanOrEqual(t[order[i - 1]!] as number);
    expect(t.writer).toEqual([expect.any(Number), expect.any(Number)]);
    expect(t.repository).toEqual([expect.any(Number), expect.any(Number)]);
    // the writer check ran beside the runtime's start (it began before the runtime was ready) and was joined before input
    expect((t.writer as number[])[0]).toBeLessThanOrEqual(t.ready as number);
    expect((t.writer as number[])[1]).toBeLessThanOrEqual(t.joined as number);
    const line = h.managed.snapshot(s.id).events.find((e) => e.kind === 'diagnostic' && e.text.startsWith('Start timing:'));
    expect(line?.text).toBe(timingLine(t));
    expect(line?.text).toMatch(/^Start timing: submitted \d+\.\d+ s after it was recorded; .*writer check \d+\.\d+ s/);
    // archived with the action (managed-history.ts keeps everything but the payload fields)
    h.ctx.orchestration.store.managedHistory.archive(h.ctx.orchestration.store.state.managed.actions.find((a) => a.id === sent.id)!);
    expect(h.ctx.orchestration.store.managedHistory.actionById(sent.id)?.timing).toEqual(t);
  });

  it('writes the operational state five times from the send to the acknowledgement of a turn, once for each change that guards something (stage labels and times ride along)', async () => {
    const runtime = new Scripted();
    const h = app(runtime);
    const s = h.create();
    // a first turn, so the conversation has a native identity and settled custody, as an everyday send does
    await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'First.' });
    await waitFor(() => (h.managed.get(s.id).execution === 'finished' && h.managed.custody.get(s.id)?.state === 'released') || undefined);
    await new Promise((r) => setTimeout(r, 1200));
    const store = h.ctx.orchestration.store, save = store.save.bind(store), result = barrier();
    runtime.hold = result.opened;
    let writes = 0, counting = true;
    vi.spyOn(store, 'save').mockImplementation(() => { if (counting) writes++; save(); });
    const sent = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Second.' });
    await waitFor(() => sent.delivery === 'acknowledged' || undefined);
    counting = false; result.open();
    // the message recorded, the generation before the start, the native binding, the submission (with the "before" evidence)
    // and the acknowledgement: five. Before 2026-11-12 the same turn wrote nine (the journal flag, the custody copy, the
    // preflight and ready stages, and the submission's stage apart from its identity write, besides these five)
    expect(writes).toBe(5);
  });
});

/** A runtime that breaks the sink's contract (review of 2026-11-13): it reports what `act` makes it report, as soon as it is
 * bound, and is ended only when it is closed. */
function rogue(act: (spec: RuntimeSpec, sink: RuntimeSink) => Promise<void>) {
  const seen = { closed: 0, thrown: [] as string[] };
  const adapter: RuntimeAdapter = { id: 'speed-rogue', start(spec, sink) {
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    void (async () => {
      await Promise.resolve();
      sink.binding(spec.nativeId ?? `native-${spec.osId}`, policy);
      try { await act(spec, sink); } catch (error) { seen.thrown.push((error as Error).message); }
    })();
    return { generation: spec.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative', interrupt: async () => 'stand-in', close: async () => { seen.closed++; finish({ state: 'unknown' }); } };
  } };
  return { adapter, seen };
}
const refusedRogue = async (h: ReturnType<typeof app>, s: { id: string }, actionId: string) => waitFor(() => { const a = h.managed.snapshot(s.id).actions.find((x) => x.id === actionId); return a?.delivery === 'failed' && h.managed.custody.get(s.id)?.state === 'released' ? a : undefined; });

describe('the service itself accepts no input before the checks have passed (review of 2026-11-13)', () => {
  it('a runtime that reports its submission without beforeSubmit, while the checks are still running, gets nothing accepted: not submitted, not acknowledged, ended', async () => {
    const writer = barrier(), refused: string[] = [];
    const { adapter, seen } = rogue(async (spec, sink) => {
      // no beforeSubmit: straight to its submission, then an acknowledgement as if its input had gone
      try { sink.stage?.('submission-begun'); } catch (error) { refused.push((error as Error).message); }
      try { sink.acknowledged(`turn-${spec.actionId}`); } catch (error) { refused.push((error as Error).message); }
    });
    const h = app(adapter, async () => { await writer.opened; });
    const s = h.create();
    const sent = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Not before the checks.' });
    const action = await refusedRogue(h, s, sent.id);
    const message = 'The runtime began its submission before Lattice Aspect had finished the checks that guard its input. Nothing was accepted as sent, and the runtime was ended.';
    // both refused: the submission at once, and the acknowledgement after it (the turn keeps the first reason)
    expect(refused).toEqual([message, 'The runtime acknowledged a turn whose submission had not begun. Nothing was recorded as delivered, and the runtime was ended.']);
    expect(seen.thrown).toEqual([]);
    expect(action).toMatchObject({ failureCode: 'FORBIDDEN', error: message, text: 'Not before the checks.' });
    expect(action.nativeTurnId).toBeUndefined();
    expect(action.timing?.submitted).toBeUndefined();
    expect(action.timing?.acknowledged).toBeUndefined();
    expect(h.managed.custody.get(s.id)).toMatchObject({ state: 'released', submitted: false, actionId: sent.id });
    expect(h.managed.get(s.id)).toMatchObject({ execution: 'failed', error: message });
    expect(seen.closed).toBeGreaterThan(0);
    writer.open();
  });

  it('a runtime that acknowledges a turn whose submission never began is refused the same way, never recorded as delivered', async () => {
    const { adapter, seen } = rogue(async (spec, sink) => {
      // its checks pass (beforeSubmit completes), but it acknowledges without beginning its submission
      await sink.beforeSubmit?.();
      sink.acknowledged(`turn-${spec.actionId}`);
    });
    const h = app(adapter);
    const s = h.create();
    const sent = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Never submitted.' });
    const action = await refusedRogue(h, s, sent.id);
    const message = 'The runtime acknowledged a turn whose submission had not begun. Nothing was recorded as delivered, and the runtime was ended.';
    expect(seen.thrown).toEqual([message]);
    expect(action).toMatchObject({ failureCode: 'FORBIDDEN', error: message });
    expect(action.nativeTurnId).toBeUndefined();
    expect(action.timing?.acknowledged).toBeUndefined();
    expect(h.managed.custody.get(s.id)).toMatchObject({ state: 'released', submitted: false });
    expect(seen.closed).toBeGreaterThan(0);
  });

  it('a completed message for a turn whose submission never began is refused the same way, never recorded as a reply', async () => {
    const { adapter, seen } = rogue(async (_spec, sink) => {
      await sink.beforeSubmit?.();
      sink.event({ kind: 'text', text: 'A reply to nothing.', itemId: 'm1' });
      sink.messageCompleted?.('m1');
    });
    const h = app(adapter);
    const s = h.create();
    const sent = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Never submitted either.' });
    const action = await refusedRogue(h, s, sent.id);
    const message = 'The runtime completed a message for a turn whose submission had not begun. Nothing was recorded as delivered, and the runtime was ended.';
    expect(seen.thrown).toEqual([message]);
    expect(action).toMatchObject({ failureCode: 'FORBIDDEN', error: message });
    expect(h.managed.custody.get(s.id)).toMatchObject({ state: 'released', submitted: false });
    expect(seen.closed).toBeGreaterThan(0);
  });
});

describe('which callers are answered once their message is recorded (review of 2026-11-13)', () => {
  it('the page\'s Send is answered once recorded; voice keeps the first-half answer, so a launch refused before its start is in its answer and said', async () => {
    const runtime = new Scripted();
    // a refusal before any process: the adapter's own preflight (Herdr H5)
    const refusing: RuntimeAdapter = { id: 'speed-preflight-refuses', preflight: async () => { throw new RuntimeNotStarted('This stand-in refused its preflight. Nothing was started.', 'PROVIDER_REFUSED'); }, start: (spec, sink) => runtime.start(spec, sink) };
    const h = app(refusing);
    // the page's Send: answered pending, the refusal recorded on the message afterwards
    const page = h.create();
    const answer = await call(h.server, 'POST', `/api/managed/sessions/${page.id}/send`, { idempotencyKey: 'speed-page-send', text: 'From the page.' }, h.headers);
    expect(answer.status).toBe(200);
    expect(answer.json.delivery).toBe('pending');
    const recorded = await waitFor(() => h.managed.snapshot(page.id).actions.find((a) => a.id === answer.json.id && a.delivery === 'failed'));
    expect(recorded.error).toBe('This stand-in refused its preflight. Nothing was started.');
    // voice's message_agent, through its own action: the same refusal comes back in its answer, and it says so
    const spoken = h.create();
    const env = { ctx: h.ctx, ui: { focusedConversation: { managedId: spoken.id } }, navigate: async () => ({ ok: true }), callUsage: () => ({}) } as unknown as ActionEnv;
    const prepared = await ACTION_BY_NAME.get('message_agent')!.run(env, { text: 'From the voice.' }) as { kind: string; execute(key: string): Promise<{ status: string; say: string }> };
    expect(prepared.kind).toBe('prepared');
    const outcome = await prepared.execute('speed-voice-0001');
    expect(outcome.status).toBe('failed');
    expect(outcome.say).toMatch(/was not delivered: This stand-in refused its preflight\. Nothing was started\./);
    expect(runtime.starts).toBe(0);
  });

  it('only the page\'s Send route asks for that answer; voice, rooms, team deliveries, the Orchestrator, the gateway and handoffs keep the first-half answer', () => {
    const server = path.join(__dirname, '..'), files: string[] = [];
    const walk = (dir: string) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) { if (e.name !== '__tests__') walk(p); } else if (e.name.endsWith('.ts')) files.push(p); } };
    walk(server);
    const asking = files.filter((f) => fs.readFileSync(f, 'utf8').includes("answer: 'recorded'")).map((f) => path.relative(server, f).replace(/\\/g, '/'));
    // and the person's answer to a question in the page (components, 2026-11-25): replyComponent, called only by its page
    // route, sends that answer as the person's own message the same way, once, beside the question's reply
    expect(asking).toEqual(['agents/managed/routes.ts', 'agents/managed/service.ts']);
    const inService = fs.readFileSync(path.join(server, 'agents', 'managed', 'service.ts'), 'utf8').split('\n').filter((line) => line.includes("answer: 'recorded'"));
    expect(inService).toHaveLength(1);
    expect(inService[0]).toMatch(/reply: \{ componentId/);
    expect(fs.readFileSync(path.join(server, 'voice', 'actions.ts'), 'utf8')).toMatch(/sendManaged\(env\.ctx, s\.id, \{ idempotencyKey: key, text: args\.text \}\);/);
  });
});

/** The invariant on every runtime, through the managed service with each runtime's real adapter and its stand-in. */
type Case = { name: string; provider: Backend; access: AccessMode; spawns: boolean; local?: 'strata' | 'hermes'; role?: 'review' | 'edit'; make(root: string, dataDir: string): { adapter: RuntimeAdapter; model: string; inputs(): number; started?(): boolean } };
const fixtureBin = (script: string) => ({ path: process.execPath, prefixArgs: [script], needsShell: false });
const AGY = `
const fs = require('fs'), path = require('path');
const root = process.env.AOS_FIXTURE_ROOT, args = process.argv.slice(2);
const log = (x) => fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify(x) + '\\n');
if (args[0] === '--version') { process.stdout.write('1.5.3\\n'); process.exit(0); }
if (args[0] === '--help') { process.stderr.write(${JSON.stringify(AGY_HELP)} + '\\n'); process.exit(0); }
log({ args });
const id = 'c0ffee00-1111-4222-8333-444455556666', out = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
out({ event: 'init', conversation_id: id, init: { cwd: process.cwd(), tools: ['view_file'], permission_mode: 'request-review' } });
let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => { if (!input) return; log({ input }); out({ event: 'step_update', conversation_id: id, step_update: { conversation_id: id, step_index: 0, state: 'DONE', step_type: 'PLANNER_RESPONSE', text_delta: 'done' } }); out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: 'done' } }); });
`;
const CASES: Case[] = [
  // the fixture runtime reports the Edit role's tools, as in the other files that run it
  { name: 'Claude', provider: 'claude', access: 'restricted', spawns: true, role: 'edit', make: (root) => {
    const home = path.join(root, 'home'); fs.mkdirSync(home, { recursive: true });
    const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AOS_FIXTURE_ROOT: root };
    return { adapter: new ClaudeManagedAdapter(fixtureBin(runtimeFixture(root, 'claude')), env, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' }), model: 'fixture-model', inputs: () => lines(path.join(root, 'calls.jsonl')).filter((c) => c.fixture === 'policy-probe').length };
  } },
  { name: 'Codex', provider: 'codex', access: 'standard', spawns: true, make: (root) => {
    const home = path.join(root, 'home'); fs.mkdirSync(home, { recursive: true });
    const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root };
    return { adapter: new CodexManagedAdapter(fixtureBin(runtimeFixture(root, 'codex')), env, { account: 'chatgpt', modelProvider: 'openai' }), model: 'fixture-model', inputs: () => lines(path.join(root, 'calls.jsonl')).filter((c) => c.method === 'turn/start').length };
  } },
  { name: 'Gemini (agy)', provider: 'antigravity', access: 'standard', spawns: true, make: (root) => {
    const home = path.join(root, 'home'), paths: AntigravityPaths = { settings: path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), customization: path.join(home, '.gemini', 'config') };
    fs.mkdirSync(path.dirname(paths.settings), { recursive: true }); fs.mkdirSync(paths.customization, { recursive: true });
    fs.writeFileSync(paths.settings, JSON.stringify({ permissions: { deny: ['write_file(.git/)', ...NEBULA_DENY] } }));
    const script = path.join(root, 'agy-stand-in.cjs'); fs.writeFileSync(script, AGY);
    return { adapter: new AntigravityManagedAdapter(fixtureBin(script), paths, { ...process.env, AOS_FIXTURE_ROOT: root }), model: 'gemini-fixture-high', inputs: () => lines(path.join(root, 'calls.jsonl')).filter((c) => c.input).length };
  } },
  { name: 'Grok', provider: 'grok', access: 'standard', spawns: true, make: (root) => ({ adapter: new GrokManagedAdapter(fixtureBin(path.join(FIXTURES, 'fake-grok.cjs')), { ...process.env, AOS_FIXTURE_ROOT: root, AOS_GROK_MODE: 'ok' }, path.join(root, 'home')), model: 'grok-4.6', inputs: () => lines(path.join(root, 'calls.jsonl')).filter((c) => c.prompt !== undefined).length }) },
  // the message is on cursor-agent's command line, so its start is its submission: it starts only after every check
  // Agentic OS runs Strata's loop itself: no process; its model server is asked its list beside the checks, never a chat
  { name: 'Local · Strata', provider: 'local', local: 'strata', access: 'restricted', spawns: false, make: (_root, dataDir) => {
    const before = standin.requests.length, chats = () => standin.requests.slice(before).filter((r) => r.path.includes('chat'));
    return { adapter: new LocalManagedAdapter({ url: standin.url, keyEnv: 'AOS_TEST_NO_KEY', dataDir }), model: `strata:${STANDIN_MODEL}`, inputs: () => chats().length, started: () => standin.requests.slice(before).some((r) => r.path.includes('models')) };
  } },
  { name: 'Local · Hermes', provider: 'local', local: 'hermes', access: 'standard', spawns: true, make: (root, dataDir) => ({ adapter: new LocalManagedAdapter({ url: standin.url, keyEnv: 'AOS_TEST_NO_KEY', dataDir, hermes: { bin: fixtureBin(path.join(FIXTURES, 'fake-hermes.cjs')), modelUrl: 'http://192.168.1.50:8080/v1', env: { ...process.env, AOS_FIXTURE_ROOT: root, AOS_HERMES_MODE: 'ok' } } }), model: 'hermes:default', inputs: () => lines(path.join(root, 'calls.jsonl')).filter((c) => c.prompt !== undefined).length }) },
];

describe('no input reaches a runtime until every check has passed; a refusal after its start leaves nothing behind (every runtime)', () => {
  const REFUSAL = 'Claude writer ownership cannot be checked. No continuation was sent.';
  // the owner's setting pinned for each case, whatever the default for a first install is: on for every runtime, and off once
  // (Codex), so a change of SPAWN_STARTER_DEFAULT changes nothing these cover
  for (const c of CASES) for (const starter of c.provider === 'codex' ? [true, false] : [true]) it(`${c.name}${starter ? '' : ', the starter off'}: a writer check that refuses once its runtime has started`, async () => {
    const root = tmpDir('aos-speed-'), stand = { current: undefined as ReturnType<Case['make']> | undefined, session: '' };
    const ref: { managed?: ManagedSessions } = {};
    // started by the job broker, off the service's thread, exactly when the starter serves this runtime (runtime-starter.ts)
    const brokerStarts = vi.spyOn(runtimeJobs, 'startRuntime');
    // the check waits until the runtime has started (its process recorded in custody; Strata: its model server asked;
    // Cursor: its preflight passed, since its start is its submission), then refuses
    const h = app({ id: 'speed-runtime', start: (spec, sink) => stand.current!.adapter.start(spec, sink), preflight: (spec) => stand.current!.adapter.preflight?.(spec) ?? Promise.resolve() }, async () => {
      if (c.spawns) await waitFor(() => (ref.managed!.custody.get(stand.session)?.processes.length ?? 0) > 0 || undefined, 60_000);
      else if (stand.current!.started) await waitFor(() => stand.current!.started!() || undefined, 60_000);
      else await new Promise((r) => setTimeout(r, 300));
      throw coded(REFUSAL, 'UNAVAILABLE');
    });
    ref.managed = h.managed;
    h.ctx.store.mutate((s) => { s.preferences.spawnStarter = starter; });
    stand.current = c.make(root, h.config.dataDir);
    const net = permissionOptions(c.provider, c.access).network.find((x) => x.available && x.value === 'on');
    const s = h.create(c.provider, { model: stand.current.model, role: c.role ?? 'review', policy: c.role === 'edit' ? 'workspace' : 'review', access: c.access, ...(net && c.provider !== 'codex' && c.provider !== 'claude' ? { network: 'on' } : {}), ...(c.local === 'hermes' ? { localRuntime: 'hermes' } : {}) });
    stand.session = s.id;
    const sent = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Never delivered.' }, { answer: 'recorded' });
    const action = await waitFor(() => { const a = h.managed.snapshot(s.id).actions.find((x) => x.id === sent.id); const r = h.managed.custody.get(s.id); return a?.delivery === 'failed' && r?.state === 'released' ? a : undefined; }, 60_000);
    // the send failed with the check's reason, its text kept; the conversation says why
    expect(action.error).toBe(REFUSAL);
    expect(action.text).toBe('Never delivered.');
    expect(h.managed.get(s.id)).toMatchObject({ execution: 'failed', error: REFUSAL });
    // nothing was submitted: custody says so, no submission was timed, and the stand-in received no input
    const record = h.managed.custody.get(s.id)!;
    expect(record).toMatchObject({ state: 'released', submitted: false, generation: action.generation });
    expect(action.timing?.submitted).toBeUndefined();
    expect(action.timing?.writer).toEqual([expect.any(Number), expect.any(Number)]);
    expect(stand.current.inputs()).toBe(0);
    // the process it had started was ended, and its exit observed; one that starts only with its input never started
    if (c.spawns) {
      expect(record.processes.length).toBeGreaterThan(0);
      expect(record.processes.every((p) => p.observed === 'gone')).toBe(true);
      for (const p of record.processes) await waitFor(() => !alive(p.pid) || undefined, 10_000);
      expect(action.timing?.spawned).toBeLessThanOrEqual((action.timing?.writer as number[])[1]!);
    } else expect(record.processes).toEqual([]);
    // the switch and the owner's setting, pinned above, decide it
    expect(brokerStarts.mock.calls.length > 0).toBe(c.spawns && process.platform === 'win32' && starterOn() && starter && STARTER.has(c.provider as StarterRuntime));
    // its stage record says in one word which way its process started (spawn package follow-up): one with no process, none
    expect(Object.keys(action.timing ?? {}).filter((k) => k === 'starter' || k === 'spawn')).toEqual(c.spawns ? [brokerStarts.mock.calls.length > 0 ? 'starter' : 'spawn'] : []);
    brokerStarts.mockRestore();
  }, 120_000);
});
