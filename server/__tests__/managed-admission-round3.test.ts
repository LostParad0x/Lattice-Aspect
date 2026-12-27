import { vi } from 'vitest';
import type * as ChildProcesses from 'node:child_process';
// Installed before application imports. These schedules never start a process or make a network request.
vi.hoisted(() => { process.kill = (() => { throw Error('Host termination forbidden'); }) as typeof process.kill; globalThis.fetch = (() => { throw Error('Network forbidden'); }) as typeof fetch; });
vi.mock('node:child_process', async original => {
  const actual = await original<typeof ChildProcesses>();
  const forbidden = () => { throw Error('Child processes forbidden in admission schedules'); };
  const spawnSync = (file: string, args: string[]) => {
    if (file === 'git' && args.includes('init')) return { status: 0, stdout: '', stderr: '' };
    if (/^(where(\.exe)?|which)$/.test(file)) return { status: 1, stdout: '', stderr: '' };
    return forbidden();
  };
  const guarded = { ...actual, spawnSync, spawn: forbidden, execFile: forbidden, execFileSync: forbidden, exec: forbidden, execSync: forbidden, fork: forbidden };
  return { ...guarded, default: guarded };
});
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('Host process observation forbidden'); } }));
vi.mock('../lib/git.js', async original => ({ ...await original<object>(), repositoryRoot: (cwd: string) => cwd, authorizedEvidenceRoot: (cwd: string) => cwd, authorizedRecordedEvidenceRoot: (refs: any) => refs?.root, treeState: (root: string) => ({ root, tree: 'synthetic-tree', branch: 'fixture', dirty: 0, files: [], strength: 'content' }), recentCommits: () => [] }));
vi.mock('../lib/evidence.js', () => {
  const tree = (root: string) => ({ root, tree: 'synthetic-tree', branch: 'fixture', dirty: 0, files: [], strength: 'content' });
  return { writerRootEvidence: async (root: string) => root, treeEvidence: async (root: string) => tree(root), recordedEvidence: async (refs: any) => tree(refs?.root), handoffEvidence: async (job: any) => ({ tree: tree(job.cwd), root: job.cwd, commits: [] }) };
});

import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createApp, testApp, waitFor, call } from './helpers.js';
import { managedDraft } from '../drafts/managed.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { RuntimeNotStarted } from '../agents/managed/contract.js';
import { OrchestrationStore, writeDurable } from '../orchestration/store.js';
import { ownedProcess } from '../agents/managed/owned-process.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { retryableHold, type Backend } from '../../shared/unified.js';
import { managedNonDelivery } from '../orchestration/dispatch.js';
import * as evidence from '../lib/evidence.js';

function barrier() {
  let release!: () => void, reached!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { reached = resolve; });
  return { release, entered, hold: async () => { reached(); await wait; } };
}
class Runtime implements RuntimeAdapter {
  id = 'round3-in-memory';
  calls: Array<{ spec: RuntimeSpec; sink: RuntimeSink; handle: RuntimeHandle; finish: (r: Awaited<RuntimeHandle['done']>) => void; closed: boolean }> = [];
  inputs: string[] = [];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(resolve => { finish = resolve; });
    const call = { spec, sink, finish, closed: false, handle: undefined as unknown as RuntimeHandle };
    call.handle = { generation: spec.generation!, done, cleanupCause: () => 'cooperative', interrupt: async () => { finish({ state: 'interrupted' }); return 'synthetic interrupt'; }, close: async () => { call.closed = true; finish({ state: 'failed', error: 'Synthetic runtime closed' }); } };
    this.calls.push(call); return call.handle;
  }
  // as every real adapter does: submitted after beforeSubmit, where the checks that guard input are joined
  async input(i = 0) { const call = this.calls[i]!; await call.sink.beforeSubmit?.(); call.sink.stage?.('submission-begun'); this.inputs.push(call.spec.text); call.sink.identified?.(`native-${call.spec.osId}`); call.sink.acknowledged(`turn-${call.spec.actionId}`); }
}
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0)) await cleanup(); vi.restoreAllMocks(); });
function fixture(provider: Backend, more: { observationRetry?: { firstMs?: number; maxMs?: number; tries?: number } } = {}) {
  const h = testApp(), runtime = new Runtime(), custodyWriter = vi.fn(writeDurable);
  const dirs = Object.fromEntries(['claudeProjects', 'codexSessions', 'claudeApp', 'claudeSessions'].map(key => { const dir = path.join(h.root, 'synthetic-providers', key); fs.mkdirSync(dir, { recursive: true }); return [key, dir]; }));
  Object.assign(h.ctx.agents, { dirs, claudeLiveFn: async () => [] });
  const deps = { config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, custodyWriter, adapters: { claude: runtime, codex: runtime }, ...more };
  const managed = new ManagedSessions(deps); h.ctx.agents.managed = managed;
  const create = (p = provider) => managed.create({ provider: p, idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'workspace', trustRuntime: true } });
  const send = (id: string, text: string) => managed.send(id, { idempotencyKey: randomUUID(), text });
  const target = create();
  cleanups.push(() => managed.shutdown().catch(() => undefined));
  return { ...h, deps, runtime, managed, create, send, target, custodyWriter };
}
function reboot(h: ReturnType<typeof fixture>) {
  const managed = new ManagedSessions({ ...h.deps, providers: testApp().ctx.providers, operations: new OrchestrationStore(h.config.dataDir) });
  cleanups.push(() => managed.shutdown().catch(() => undefined)); return managed;
}
async function handoff(h: ReturnType<typeof fixture>) {
  const source = h.create(h.target.provider === 'claude' ? 'codex' : 'claude');
  const pair = { source: { provider: source.provider, sessionId: source.id }, target: { provider: h.target.provider, sessionId: h.target.id } };
  const draft = await h.ctx.orchestration.draft({ kind: 'handoff', ...pair });
  const d = await h.ctx.orchestration.prepare({ kind: 'handoff', ...pair, idempotencyKey: randomUUID(), route: 'continue', text: draft.text, tree: draft.refs?.tree });
  await h.ctx.orchestration.approve(d.id, d.approval.bindingHash);
  const action = await waitFor(() => {
    const view = h.ctx.orchestration.view(d.id);
    if (['held', 'failed', 'delivery-unknown'].includes(view.state)) throw Error(`Fixture handoff refused before target action: ${view.stateReason}`);
    return h.deps.operations.state.managed.actions.find(a => a.dispatchId === d.id);
  });
  return { d, action };
}

describe.each(['claude', 'codex'] as const)('round 3 submission authority (%s)', provider => {
  it.each(['cancel', 'quit'] as const)('%s during fresh evidence collection cannot reach the input gate', async intent => {
    const h = fixture(provider), { action } = await handoff(h), gate = barrier(); cleanups.unshift(async () => gate.release());
    await waitFor(() => h.runtime.calls.length === 1);
    const original = evidence.recordedEvidence; vi.spyOn(evidence, 'recordedEvidence').mockImplementation(async (...args) => { await gate.hold(); return original(...args); });
    const call = h.runtime.calls[0]!, input = (async () => { await call.sink.beforeSubmit?.(); await h.runtime.input(); })(); void input.catch(() => undefined);
    await gate.entered; const stop = intent === 'quit' ? h.managed.shutdown() : undefined; if (intent === 'cancel') h.managed.cancel(action.id);
    gate.release(); await expect(input).rejects.toThrow(/Cancelled|cancelled|closing/); await stop;
    expect(h.runtime.inputs).toEqual([]); expect(action.delivery).toBe('cancelled');
  });
  it('Quit joins final evidence and pressure flushing before releasing maintenance authority', async () => {
    const h = fixture(provider); await h.send(h.target.id, 'finish safely'); await h.runtime.input();
    const gate = barrier(), original = evidence.treeEvidence; cleanups.unshift(async () => gate.release());
    vi.spyOn(evidence, 'treeEvidence').mockImplementation(async (...args) => { await gate.hold(); return original(...args); });
    h.runtime.calls[0]!.finish({ state: 'finished' }); await gate.entered;
    let stopped = false; const stop = h.managed.shutdown().then(() => { stopped = true; }); await new Promise<void>(resolve => setImmediate(resolve)); expect(stopped).toBe(false);
    gate.release(); await stop; expect((h.managed as any).finalizations.size).toBe(0); expect((h.managed as any).handles.size).toBe(0); expect(h.managed.get(h.target.id).execution).toBe('finished');
  });
  it('detached Quit authority cannot publish a queued batch after pressure maintenance yields', async () => {
    const h = fixture(provider); await h.send(h.target.id, 'pending output'); await h.runtime.input();
    const gate = barrier(); cleanups.unshift(async () => gate.release());
    vi.spyOn(h.deps.operations.managedHistory, 'prepareAppend').mockImplementationOnce(() => gate.hold());
    const append = vi.spyOn(h.deps.operations, 'appendManagedEvents');
    h.runtime.calls[0]!.sink.event({ kind: 'text', text: 'not yet durable' }); h.managed.snapshot(h.target.id);
    await gate.entered; h.managed.detachForQuit(true); gate.release();
    await new Promise<void>(resolve => setImmediate(resolve)); h.managed.snapshot(h.target.id);
    expect(append).not.toHaveBeenCalled();
    expect(h.managed.snapshot(h.target.id).events.some(event => event.text === 'not yet durable')).toBe(false);
  });
  it('nullable SDK parent identities retain streamed text without ending the turn', async () => {
    const h = fixture(provider); await h.send(h.target.id, 'stream normally'); await h.runtime.input();
    h.runtime.calls[0]!.sink.event({ kind: 'text', text: 'top level SDK message', parentId: null as unknown as string });
    expect(h.managed.snapshot(h.target.id).events.find(event => event.text === 'top level SDK message')).toMatchObject({ parentId: undefined });
    expect(h.managed.get(h.target.id).execution).toBe('running'); h.runtime.calls[0]!.finish({ state: 'finished' });
    await waitFor(() => h.managed.get(h.target.id).execution === 'finished');
  });
  for (const boundary of ['writer', 'maintenance', 'writer-root', 'slot'] as const) for (const intent of ['cancel', 'outbox', 'quit'] as const) it(`${intent} while ${boundary} yields prevents input and late starts`, async () => {
    const h = fixture(provider); if (boundary === 'writer-root') h.target.config.policy = 'workspace';
    await h.send(h.target.id, 'A'); await h.runtime.input();
    const queued = intent === 'outbox' ? await handoff(h) : { action: await h.send(h.target.id, 'B'), d: undefined };
    const gate = barrier();
    cleanups.unshift(async () => gate.release());
    if (boundary === 'writer') h.deps.checkWriter = gate.hold;
    else if (boundary === 'maintenance') { const original = h.deps.operations.prepareAdmission.bind(h.deps.operations); vi.spyOn(h.deps.operations, 'prepareAdmission').mockImplementation(async () => { await gate.hold(); await original(); }); }
    else if (boundary === 'writer-root') { const original = evidence.writerRootEvidence; vi.spyOn(evidence, 'writerRootEvidence').mockImplementation(async (...args) => { await gate.hold(); return original(...args); }); }
    else { const original = h.ctx.providers.runner.owned.acquire.bind(h.ctx.providers.runner.owned); vi.spyOn(h.ctx.providers.runner.owned, 'acquire').mockImplementation(async (...args) => { await gate.hold(); return original(...args); }); }
    h.runtime.calls[0]!.finish({ state: 'finished' }); await gate.entered;
    let stopped = false;
    const quit = intent === 'quit' ? h.managed.shutdown().then(() => { stopped = true; }) : undefined;
    if (intent === 'outbox') { expect(h.ctx.orchestration.view(queued.d!.id).canCancel).toBe(true); await h.ctx.orchestration.cancel(queued.d!.id); }
    if (intent === 'cancel') { h.managed.cancel(queued.action.id); h.managed.cancel(queued.action.id); }
    expect(queued.action.delivery).toBe('cancelled');
    await Promise.resolve(); if (quit) expect(stopped).toBe(false);
    gate.release(); await quit;
    await waitFor(() => !(h.managed as any).starting.size);
    // Send speed (2026-11-12): the writer check runs beside the runtime's start, and the maintenance beside the send, so B's
    // runtime may have started; it got no input and was ended. The writer-root look and the slot still come before a start.
    const beside = boundary === 'writer' || boundary === 'maintenance';
    if (beside && h.runtime.calls.length === 2) await waitFor(() => h.runtime.calls[1]!.closed || undefined);
    expect(h.runtime.calls.length).toBeLessThanOrEqual(beside ? 2 : 1); expect(h.runtime.inputs).toEqual(['A']);
    expect(queued.action.delivery).toBe('cancelled'); expect(queued.action.text).toBeTruthy(); expect(queued.action.error).toMatch(/before transmission/);
    if (queued.d) expect(h.ctx.orchestration.view(queued.d.id).state).toBe('cancelled');
    if (quit) expect((h.managed as any).handles.size).toBe(0);
  });
  it('Cancel remains effective after adapter creation and before its input callback', async () => {
    const h = fixture(provider), action = await h.send(h.target.id, 'cancel before input');
    expect(h.runtime.calls).toHaveLength(1); h.managed.cancel(action.id);
    await expect(h.runtime.input()).rejects.toThrow(/Cancelled/); expect(h.runtime.inputs).toEqual([]);
    await waitFor(() => !h.managed.get(h.target.id).activeAction);
    expect(action.delivery).toBe('cancelled'); expect(h.managed.custody.get(h.target.id)?.submitted).toBe(false);
    await h.send(h.target.id, 'next deliberate message'); await h.runtime.input(1); expect(h.runtime.inputs).toEqual(['next deliberate message']);
  });
  it('input boundary wins over later Cancel without falsely recalling acknowledged input', async () => {
    const h = fixture(provider), action = await h.send(h.target.id, 'submitted'); await h.runtime.input();
    expect(() => h.managed.cancel(action.id)).toThrow(/already have been submitted/);
    expect(action.delivery).toBe('acknowledged'); expect(h.runtime.inputs).toEqual(['submitted']);
  });
  // Send speed (2026-11-12): maintenance no longer holds a send's launch (OrchestrationStore.admit runs it beside), so the
  // writer custody that used to appear while a launch waited in maintenance is met at the reservation itself here
  it('writer custody met at admission holds only this action and retains later FIFO work', async () => {
    const h = fixture(provider); await h.send(h.target.id, 'A'); await h.runtime.input();
    const b = await h.send(h.target.id, 'B'), c = await h.send(h.target.id, 'C');
    const assert = vi.spyOn(h.managed.custody, 'assertWriter').mockImplementationOnce(() => { throw Object.assign(Error('Synthetic intervening custody'), { code: 'CONFLICT' }); });
    h.runtime.calls[0]!.finish({ state: 'finished' }); await waitFor(() => h.runtime.calls.length === 2);
    expect(b.delivery).toBe('held'); expect(c.delivery).toBe('transmitting'); expect(h.runtime.calls[1]!.spec.text).toBe('C'); expect(h.target.execution).toBe('starting');
    assert.mockRestore();
  });
  it.each(['held', 'failed', 'cancelled'] as const)('restart aligns pre-submission %s without replay or transcript lookup', async delivery => {
    const h = fixture(provider); await h.send(h.target.id, 'A'); await h.runtime.input(); const queued = await handoff(h);
    h.deps.operations.mutate(() => { queued.action.delivery = delivery; queued.action.stage = 'terminal'; queued.action.failureCode = delivery === 'cancelled' ? 'CANCELLED' : 'STALE'; });
    const transcript = vi.spyOn(h.ctx.agents, 'transcriptFile').mockImplementation(() => { throw Error('No receipt lookup should be needed for positive non-delivery evidence'); });
    h.ctx.orchestration.start(); expect(h.ctx.orchestration.view(queued.d.id).state).toBe(delivery); expect(h.runtime.calls).toHaveLength(1); expect(transcript).not.toHaveBeenCalled();
  });
});

it('missing receipts or a generation without matching custody never prove non-delivery', () => {
  const action = { delivery: 'failed', generation: 'generation', id: 'action' } as any;
  expect(managedNonDelivery(action)).toBeUndefined();
  expect(managedNonDelivery(action, { actionId: 'action', generation: 'other', submitted: false } as any)).toBeUndefined();
  expect(managedNonDelivery(action, { actionId: 'action', generation: 'generation', submitted: true } as any)).toBeUndefined();
});

it.each([true, false])('Claude first turn stopped during launch accepts a new send only with explicit no-input evidence (%s)', async proved => {
  const h = fixture('claude'), id = h.target.id;
  const first = await h.send(id, 'Do not replay');
  const call = h.runtime.calls[0]!;
  await call.sink.beforeSubmit?.();
  call.sink.stage?.('submission-begun'); // host admitted this turn, but the SDK has not necessarily seen input
  call.finish({ state: 'interrupted', ...(proved ? { inputNotSubmitted: true as const } : {}) });
  await waitFor(() => h.managed.custody.get(id)?.state === 'released');
  await h.managed.shutdown();
  const current = reboot(h);
  expect(current.actionOutcome(first.id)?.action.delivery).toBe(proved ? 'cancelled' : 'unknown');
  expect(h.runtime.calls).toHaveLength(1);
  const next = current.send(id, { idempotencyKey: 'deliberate-follow-up', text: 'New message' });
  if (proved) {
    expect((await next).delivery).toBe('transmitting');
    expect(h.runtime.calls.map(x => x.spec.text)).toEqual(['Do not replay', 'New message']);
    await h.runtime.input(1);
    h.runtime.calls[1]!.finish({ state: 'finished' });
    await waitFor(() => current.custody.get(id)?.state === 'released');
    expect(h.runtime.inputs).toEqual(['New message']);
  } else {
    await expect(next).rejects.toThrow(/native session.*identity could not be saved/);
    expect(h.runtime.calls).toHaveLength(1);
  }
  await current.shutdown();
});

describe.each(['claude', 'codex'] as const)('round 3 durable recovery (%s)', provider => {
  it('a later reservation preceding operational commit remains scoped and recoverable through four boots', async () => {
    const h = fixture(provider), first = await h.send(h.target.id, 'A'); await h.runtime.input(); h.runtime.calls[0]!.finish({ state: 'finished' });
    await waitFor(() => h.managed.custody.get(h.target.id)?.state === 'released');
    const save = h.deps.operations.save.bind(h.deps.operations);
    vi.spyOn(h.deps.operations, 'save').mockImplementation(() => { if (h.deps.operations.state.managed.actions.some(a => a.text === 'B' && a.delivery === 'transmitting')) throw Error('crash after second reservation, before operational commit'); save(); });
    await expect(h.send(h.target.id, 'B')).rejects.toThrow(/crash after second/);
    expect(h.runtime.calls).toHaveLength(1); h.managed.detachForQuit(false);
    let current!: ManagedSessions;
    for (let boot = 0; boot < 4; boot++) {
      current = reboot(h); expect(current.availability()).toBeUndefined();
      const record = current.custody.get(h.target.id)!;
      expect(record.actionId).not.toBe(first.id); expect(record.submitted).toBe(false);
      if (boot < 2) expect(() => current.custody.assertWriter(h.target.cwd)).toThrow(/Unfinished programs/);
      expect(() => current.custody.assertWriter(path.join(h.root, 'unrelated'))).not.toThrow();
      if (boot === 1) { const inspected = await current.inspectCustody(h.target.id, record.actionId, record.revision); current.attestCustody(h.target.id, record.actionId, inspected.revision, 'Inspected this synthetic scope; no writers remain.', true); }
      if (boot === 0) {
        const ops = (current as any).deps.operations as OrchestrationStore;
        ops.mutate(state => { for (let i = 0; i < 205; i++) state.managed.actions.push({ id: `other-${i}`, key: `other-${i}`, digest: 'fixture', sessionId: 'other', kind: 'answer', delivery: 'acknowledged', createdAt: 'fixture', updatedAt: 'fixture' }); });
        await ops.prepareAdmission(); expect(ops.state.managed.actions.some(a => a.id === record.actionId)).toBe(true);
      }
      if (boot < 3) await current.shutdown();
    }
    const refused = current.snapshot(h.target.id).actions.find(a => a.text === 'B')!;
    expect(refused.delivery).toBe('cancelled'); expect(current.get(h.target.id).binding.nativeId).toBe(`native-${h.target.id}`);
    const next = await current.send(h.target.id, { idempotencyKey: 'fourth-boot-new-intent', text: 'C' });
    expect(next.delivery).toBe('transmitting'); expect(h.runtime.calls).toHaveLength(2); expect(h.runtime.calls[1]!.spec.nativeId).toBe(`native-${h.target.id}`);
  });
  it('missing custody never imports an older unknown action after a later resolved send', async () => {
    const h = fixture(provider), first = await h.send(h.target.id, 'A'); await h.runtime.input(); h.runtime.calls[0]!.finish({ state: 'finished' });
    await waitFor(() => h.managed.custody.get(h.target.id)?.state === 'released');
    const second = await h.send(h.target.id, 'B'); await h.runtime.input(1); h.runtime.calls[1]!.finish({ state: 'finished' });
    await waitFor(() => h.target.exitConfirmedFor === second.id);
    h.deps.operations.mutate(() => { first.delivery = 'unknown'; first.terminalResult = undefined; first.custody = undefined; });
    await h.managed.shutdown(); fs.renameSync(h.managed.custody.file, h.managed.custody.file + '.fixture-original');
    for (let boot = 0; boot < 3; boot++) { const current = reboot(h); expect(current.availability()).toBeUndefined(); expect(current.custody.get(h.target.id)).toBeUndefined(); expect(current.get(h.target.id).execution).toBe('finished'); await current.shutdown(); }
  });
  it.each(['custody', 'operational', 'both'] as const)('native identity persistence failure in %s never authorizes a replacement native thread', async fault => {
    const h = fixture(provider); await h.send(h.target.id, 'A');
    const native = `native-${h.target.id}`;
    if (fault !== 'operational') h.custodyWriter.mockImplementation((file, text) => { if (JSON.parse(text).records.some((r: any) => r.nativeId === native)) throw Error('native custody write failure'); writeDurable(file, text); });
    if (fault !== 'custody') { const save = h.deps.operations.save.bind(h.deps.operations); vi.spyOn(h.deps.operations, 'save').mockImplementation(() => { if (h.deps.operations.state.managed.sessions.some(s => s.binding.nativeId === native)) throw Error('native operational write failure'); save(); }); }
    await expect(h.runtime.input()).rejects.toThrow(/native .* write failure/);
    expect(h.runtime.inputs).toEqual(['A']); h.runtime.calls[0]!.finish({ state: 'unknown' });
    await waitFor(() => h.managed.custody.get(h.target.id)?.turn);
    h.custodyWriter.mockImplementation(writeDurable); h.managed.detachForQuit(false);
    for (let boot = 0; boot < 3; boot++) {
      const current = reboot(h), s = current.get(h.target.id);
      if (fault === 'both') {
        expect(s.binding.nativeId).toBeUndefined(); expect(s.binding.nativeIdentityRequired).toBe(true);
        const r = current.custody.get(s.id)!;
        if (!['released', 'attested'].includes(r.state)) current.attestCustody(s.id, r.actionId, r.revision, 'Synthetic runtime and descendants are independently absent.', true);
        await expect(current.send(s.id, { idempotencyKey: `blocked-native-${boot}`, text: 'must not replace identity' })).rejects.toThrow(/native session.*identity could not be saved/);
      } else { expect(s.binding.nativeId).toBe(native); expect(s.binding.nativeIdentityRequired).toBe(false); }
      await current.shutdown();
    }
    expect(h.runtime.calls).toHaveLength(1);
  });
  it('known custody result repairs a failed operational result write on three boots', async () => {
    const h = fixture(provider), action = await h.send(h.target.id, 'A'); await h.runtime.input();
    const save = h.deps.operations.save.bind(h.deps.operations);
    vi.spyOn(h.deps.operations, 'save').mockImplementation(() => { if (h.deps.operations.state.managed.actions.some(a => a.terminalResult?.state === 'finished')) throw Error('operational result write failed'); save(); });
    h.runtime.calls[0]!.finish({ state: 'finished' }); await waitFor(() => h.deps.operations.readOnly);
    expect(h.managed.custody.get(h.target.id)?.turn?.state).toBe('finished'); h.managed.detachForQuit(false);
    for (let boot = 0; boot < 3; boot++) { const current = reboot(h); expect(current.get(h.target.id).execution).toBe('finished'); expect(current.snapshot(h.target.id).actions.find(a => a.id === action.id)?.terminalResult?.state).toBe('finished'); await current.shutdown(); }
  });
  it.each(['no-effect', 'ambiguous'] as const)('%s synchronous adapter failure uses its explicit effect contract', async mode => {
    const h = fixture(provider); vi.spyOn(h.runtime, 'start').mockImplementation(() => { throw mode === 'no-effect' ? new RuntimeNotStarted('explicit pre-spawn failure') : Error('possibly spawned before throw'); });
    const action = await h.send(h.target.id, 'A');
    expect(action.delivery).toBe(mode === 'no-effect' ? 'failed' : 'unknown'); expect(h.managed.custody.get(h.target.id)?.state).toBe(mode === 'no-effect' ? 'released' : 'reserved'); expect(h.runtime.calls).toHaveLength(0);
  });
  it('a failed reservation is retryable without falsely claiming that a runtime is held', async () => {
    const h = fixture(provider); h.custodyWriter.mockImplementationOnce(() => { throw Error('reservation disk fault'); });
    const action = await h.send(h.target.id, 'A'); expect(action.delivery).toBe('failed'); expect(h.managed.custody.unavailable).toMatch(/No runtime was started/); expect(h.managed.custody.unresolved()).toHaveLength(0);
    h.managed.retryCustodyPersistence(); await h.send(h.target.id, 'new deliberate A'); expect(h.runtime.calls).toHaveLength(1);
  });
  it.each(['forced', 'timed-out', 'unexpected'] as const)('%s cleanup never releases descendant custody despite a known result', async cause => {
    const h = fixture(provider), action = await h.send(h.target.id, 'A'); await h.runtime.input(); h.runtime.calls[0]!.handle.cleanupCause = () => cause; h.runtime.calls[0]!.finish({ state: 'finished' });
    await waitFor(() => h.managed.custody.get(h.target.id)?.state === 'cleanup-pending');
    expect(h.target.execution).toBe('finished'); expect(h.managed.custody.get(h.target.id)).toMatchObject({ cleanupCause: cause, descendants: 'unresolved', turn: { state: 'finished' } });
    await expect(h.managed.interrupt(h.target.id)).rejects.toThrow(/No reply is running right now/); expect(h.target.execution).toBe('finished');
    const r = h.managed.custody.get(h.target.id)!; h.managed.attestCustody(h.target.id, action.id, r.revision, 'Synthetic writers and all descendants have ended.', true); expect(h.managed.custody.get(h.target.id)?.state).toBe('attested');
  });
  it('orphan Interrupt cannot strand unknown outcome recovery or later sends', async () => {
    const h = fixture(provider), action = await h.send(h.target.id, 'A'); await h.runtime.input(); h.runtime.calls[0]!.finish({ state: 'unknown' });
    await waitFor(() => h.managed.custody.get(h.target.id)?.state === 'cleanup-pending');
    await expect(h.managed.interrupt(h.target.id)).rejects.toThrow(/No reply is running right now/); expect(h.target.execution).toBe('unknown');
    const r = h.managed.custody.get(h.target.id)!; h.managed.attestCustody(h.target.id, action.id, r.revision, 'Synthetic runtime and descendants independently inspected.', true);
    h.managed.verdict(h.target.id, action.id, 'not-delivered', 'Synthetic user determination');
    await h.send(h.target.id, 'B'); expect(h.runtime.calls).toHaveLength(2);
  });
  it('request archival burst at 59,806 files preserves an admitted turn and its restrictive responses', async () => {
    const h = fixture(provider), action = await h.send(h.target.id, 'A'); await h.runtime.input(); const call = h.runtime.calls[0]!;
    const respond = vi.fn(async () => 'sent' as const);
    const request = (id: string) => call.sink.request({ id, nativeTurnId: 'turn', itemId: id, kind: 'approval', title: 'Synthetic permission', args: {}, detail: 'Fixture', scope: h.target.cwd, questions: [], decisions: ['deny', 'cancel'], respond });
    request('seed'); const seed = h.managed.snapshot(h.target.id).requests[0]!;
    h.deps.operations.mutate(state => { state.managed.requests = Array.from({ length: 400 }, (_, i) => ({ ...seed, id: `old-${i}`, nativeId: `old-${i}`, state: 'unknown', actionId: 'historical' })); });
    const capacity = h.deps.operations.managedHistory.capacity;
    for (let i = capacity.snapshot().files; i < 59_806; i++) capacity.record(path.join(h.root, `census-fixture-${i}`), 1);
    request('one'); request('two'); expect(h.deps.operations.readOnly).toBe(false); expect(call.closed).toBe(false); expect(action.delivery).toBe('acknowledged');
    const pending = h.managed.snapshot(h.target.id).requests.filter(r => r.state === 'pending'); expect(pending).toHaveLength(2);
    for (const r of pending) await h.managed.answer(r.id, r.binding, { decision: 'deny' }); expect(respond).toHaveBeenCalledTimes(2); expect(call.closed).toBe(false);
    expect(h.deps.operations.managedHistory.requestHistory(h.target.id).requests).toHaveLength(50);
  });
  it('large provider event identifiers are bounded before durable history without fencing the turn', async () => {
    const h = fixture(provider); await h.send(h.target.id, 'A'); await h.runtime.input();
    h.runtime.calls[0]!.sink.event({ kind: 'tool', text: 'synthetic record', sourceId: 'source'.repeat(600_000), itemId: 'item'.repeat(800_000), nativeTurnId: 'turn'.repeat(800_000), parentId: 'parent'.repeat(600_000) });
    const snapshot = h.managed.snapshot(h.target.id), event = snapshot.events.find(e => e.text === 'synthetic record')!;
    expect([event.sourceId, event.itemId, event.parentId, event.nativeTurnId].every(value => value?.startsWith('sha256:') && value.length < 100)).toBe(true); expect(h.deps.operations.readOnly).toBe(false);
  });
  it('optional request archival failure backs off while existing and new restrictive responses remain usable', async () => {
    const h = fixture(provider); await h.send(h.target.id, 'A'); await h.runtime.input(); const runtime = h.runtime.calls[0]!, respond = vi.fn(async () => 'sent' as const);
    const request = (id: string) => runtime.sink.request({ id, nativeTurnId: 'turn', itemId: id, kind: 'approval', title: 'Fixture', args: {}, detail: 'Fixture', scope: h.target.cwd, questions: [], decisions: ['deny', 'cancel'], respond });
    request('seed'); const seed = h.managed.snapshot(h.target.id).requests[0]!;
    h.deps.operations.mutate(state => { state.managed.requests = Array.from({ length: 400 }, (_, i) => ({ ...seed, id: `old-${i}`, nativeId: `old-${i}`, state: 'unknown', actionId: 'historical' })); });
    const archive = vi.spyOn(h.deps.operations.managedHistory, 'archiveRequests').mockImplementation(() => { throw Error('Synthetic optional archive write refused'); });
    request('one'); request('two'); const view = h.managed.snapshot(h.target.id); expect(view.maintenanceWarning).toMatch(/archival is delayed/); expect(archive).toHaveBeenCalledTimes(1); expect(h.deps.operations.readOnly).toBe(false);
    for (const r of view.requests.filter(r => r.state === 'pending')) await h.managed.answer(r.id, r.binding, { decision: 'deny' }); expect(respond).toHaveBeenCalledTimes(2); expect(runtime.closed).toBe(false);
  });
});

describe('shared draft and reviewed handoff identity', () => {
  const headers = (h: ReturnType<typeof fixture>) => ({ origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken });
  async function restored() {
    const h = fixture('codex'), { action, d } = await handoff(h); await waitFor(() => h.runtime.calls.length === 1); h.managed.cancel(action.id); await waitFor(() => !(h.managed as any).handles.size);
    const app = createApp(h.ctx), base = `/api/managed/sessions/${h.target.id}/draft`, body = await call(app, 'GET', `/api/managed/actions/${action.id}/restore`);
    expect(body.status).toBe(200); expect(body.json.handoffDispatchId).toBe(d.id); expect(body.json.text).toBe(h.deps.operations.get(d.id)!.authoredText);
    const current = managedDraft(h.ctx.drafts, h.target.key), saved = await call(app, 'PUT', base, { ...body.json, version: current.version }, headers(h)); expect(saved.status).toBe(200);
    return { h, app, base, saved: saved.json, d };
  }
  it('another window cannot silently inherit or remove restored provenance; explicit new intent uses CAS', async () => {
    const { h, app, base, saved } = await restored();
    const ignored = await call(app, 'PUT', base, { text: 'human draft', version: saved.version }, headers(h)); expect(ignored.status).toBe(409); expect(ignored.json.code).toBe('CONFLICT');
    const changed = await call(app, 'PUT', base, { text: 'handoff edited', handoffDispatchId: saved.handoffDispatchId, version: saved.version }, headers(h)); expect(changed.status).toBe(200);
    expect((await call(app, 'PUT', base, { text: 'human intent', newUserIntent: true, version: saved.version }, headers(h))).json.code).toBe('STALE');
    const converted = await call(app, 'PUT', base, { text: 'human intent', newUserIntent: true, version: changed.json.version }, headers(h)); expect(converted.status).toBe(200); expect(converted.json.handoffDispatchId).toBeUndefined();
  });
  it.each([false, true])('fresh reviewed delivery consumes only its restored version; newer typing=%s', async newer => {
    const { h, app, base, saved, d } = await restored(), prior = h.deps.operations.get(d.id)!;
    const source = { provider: prior.source.provider!, sessionId: prior.source.key!.split(':')[1]! }, input = { kind: 'handoff' as const, source, target: { provider: h.target.provider, sessionId: h.target.id }, route: 'continue' as const, text: 'Reviewed original source prose', idempotencyKey: randomUUID(), restoredDraft: { sessionId: h.target.id, version: saved.version, dispatchId: d.id } };
    const prepared = await h.ctx.orchestration.prepare(input); expect((await h.ctx.orchestration.prepare(input)).id).toBe(prepared.id);
    if (newer) expect((await call(app, 'PUT', base, { text: 'newer retained words', handoffDispatchId: d.id, version: saved.version }, headers(h))).status).toBe(200);
    await h.ctx.orchestration.approve(prepared.id, prepared.approval.bindingHash); await waitFor(() => h.runtime.calls.length === 2); await h.runtime.input(1); await waitFor(() => h.ctx.orchestration.view(prepared.id).state === 'acknowledged');
    const current = managedDraft(h.ctx.drafts, h.target.key); expect(current.text).toBe(newer ? 'newer retained words' : '');
    const delivered = h.runtime.inputs[0]!; expect(delivered.match(/Reviewed handoff body/g)).toHaveLength(1); expect(delivered).toContain('Reviewed original source prose'); expect(delivered).not.toContain(prior.text);
  });
  it('lost Apply response retries the exact configuration without advancing another revision', async () => {
    const h = fixture('codex'), app = createApp(h.ctx), input = { revision: h.target.configVersion, config: { ...h.target.config, model: 'another-fixture-model' } };
    const first = await call(app, 'POST', `/api/managed/sessions/${h.target.id}/config`, input, headers(h)), second = await call(app, 'POST', `/api/managed/sessions/${h.target.id}/config`, input, headers(h)); expect(first.status).toBe(200); expect(second.status).toBe(200); expect(second.json.configVersion).toBe(first.json.configVersion);
  });
});

describe.each(['claude', 'codex'] as const)('stabilization lifecycle (%s)', provider => {
  // The wait between looks is what a Stop or Quit must not sit out (2026-11-23). For those it is made 15 s here, and the bound
  // is half of it: a Stop or Quit that ends the wait takes milliseconds, one that sits it out about 15 s. Before, the bound
  // was 2,000 ms beside the default 1,000 ms wait, and a Quit made to sit the wait out passed it in 1.2 s; it failed once in a
  // full run when both test workers stalled for about two seconds, while Quit's own work measured 20 to 46 ms with every
  // processor busy.
  it.each(['recover', 'cancel', 'quit'] as const)('final pre-input observation wait can %s without discarding intent or bypassing the input gate', async outcome => {
    const WAIT_MS = 15_000, h = fixture(provider, outcome === 'recover' ? {} : { observationRetry: { firstMs: WAIT_MS, maxMs: WAIT_MS } }), { action } = await handoff(h); await waitFor(() => h.runtime.calls.length === 1);
    const original = evidence.recordedEvidence; let attempts = 0;
    vi.spyOn(evidence, 'recordedEvidence').mockImplementation(async (...args) => { if (++attempts === 1 || outcome !== 'recover') throw Object.assign(Error('Temporary observation unavailable'), { code: 'EVIDENCE_UNAVAILABLE' }); return original(...args); });
    const input = (async () => { await h.runtime.calls[0]!.sink.beforeSubmit?.(); await h.runtime.input(); })(); void input.catch(() => undefined);
    await waitFor(() => action.failureCode === 'EVIDENCE_UNAVAILABLE'); expect(action.delivery).toBe('transmitting'); expect(h.runtime.inputs).toHaveLength(0);
    if (outcome === 'recover') { await input; expect(action.delivery).toBe('acknowledged'); expect(action.failureCode).toBeUndefined(); h.runtime.calls[0]!.finish({ state: 'finished' }); }
    else { const begin = Date.now(); if (outcome === 'cancel') h.managed.cancel(action.id); else await h.managed.shutdown(); await expect(input).rejects.toThrow(/cancelled|Cancelled/); expect(Date.now() - begin).toBeLessThan(WAIT_MS / 2); expect(h.runtime.inputs).toHaveLength(0); }
  });
  it('known after-turn result survives unavailable observation, advances FIFO once, and survives three boots', async () => {
    const h = fixture(provider), onExit = vi.fn();
    // its input after beforeSubmit, as every real adapter submits (send speed: the "before" look is joined there)
    const first = await h.managed.send(h.target.id, { idempotencyKey: randomUUID(), text: 'A' }, { hooks: { onExit } }); await h.runtime.calls[0]!.sink.beforeSubmit?.(); await h.runtime.input();
    const second = await h.send(h.target.id, 'B'); expect(second.delivery).toBe('pending');
    vi.spyOn(evidence, 'treeEvidence').mockRejectedValueOnce(Object.assign(Error('Evidence worker exited (fixture)'), { code: 'EVIDENCE_UNAVAILABLE' }));
    h.runtime.calls[0]!.finish({ state: 'finished' }); await waitFor(() => h.runtime.calls.length === 2);
    expect(first.terminalResult?.state).toBe('finished'); expect(first.evidence?.after?.unavailable).toContain('Evidence worker exited'); expect(onExit).toHaveBeenCalledTimes(1);
    await h.runtime.input(1); h.runtime.calls[1]!.finish({ state: 'finished' }); await waitFor(() => !(h.managed as any).handles.size); await h.managed.shutdown();
    for (let boot = 0; boot < 3; boot++) { const current = reboot(h); expect(current.get(h.target.id).execution).toBe('finished'); expect(current.snapshot(h.target.id).actions.find(a => a.id === first.id)?.evidence?.after?.unavailable).toContain('Evidence worker exited'); await current.shutdown(); }
    expect(h.runtime.inputs).toEqual(['A', 'B']);
  });
  // Send speed (2026-11-12): the "before" look runs beside the runtime's start, so a look that gets no answer is tried again
  // in place while that runtime waits for its input, the queue behind it kept; nothing is submitted before the look answers
  it('temporary before-turn evidence failure is tried again in place, keeps the queue, then sends the unchanged intent', async () => {
    const h = fixture(provider, { observationRetry: { firstMs: 20, maxMs: 40, tries: 8 } }), original = evidence.treeEvidence; let unavailable = true;
    vi.spyOn(evidence, 'treeEvidence').mockImplementation(async (...args) => { if (unavailable) throw Object.assign(Error('Evidence queue full (fixture)'), { code: 'EVIDENCE_UNAVAILABLE' }); return original(...args); });
    const a = await h.send(h.target.id, 'A'), b = await h.send(h.target.id, 'B');
    expect(a.delivery).toBe('transmitting'); expect(b.delivery).toBe('pending'); expect(h.runtime.calls).toHaveLength(1);
    await waitFor(() => a.failureCode === 'EVIDENCE_UNAVAILABLE');
    const input = (async () => { await h.runtime.calls[0]!.sink.beforeSubmit?.(); await h.runtime.input(); })(); void input.catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 100)); expect(h.runtime.inputs).toEqual([]);
    unavailable = false; await input; expect(a.failureCode).toBeUndefined();
    h.runtime.calls[0]!.finish({ state: 'finished' }); await waitFor(() => h.runtime.calls.length === 2); await h.runtime.calls[1]!.sink.beforeSubmit?.(); await h.runtime.input(1); h.runtime.calls[1]!.finish({ state: 'finished' }); await waitFor(() => !(h.managed as any).handles.size);
    expect(h.runtime.inputs).toEqual(['A', 'B']);
  });
  // Review of 2026-11-11: it used to be tried again every second, for ever. Now with a growing wait (doubled each time, up
  // to the cap), a bounded number of times; then held with the reason, until the owner presses Retry. Waits shortened here.
  it('a before-turn observation that keeps failing is tried again with a growing wait, then held with the reason until the owner presses Retry', async () => {
    const h = fixture(provider, { observationRetry: { firstMs: 23, maxMs: 70, tries: 3 } }), original = evidence.treeEvidence, timer = globalThis.setTimeout, waits: number[] = [];
    let unavailable = true, looks = 0;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => { if (ms !== undefined && [23, 46, 70, 92].includes(ms)) waits.push(ms); return timer(fn, ms, ...rest); }) as typeof setTimeout);
    vi.spyOn(evidence, 'treeEvidence').mockImplementation(async (...args) => { if (unavailable) { looks++; throw Object.assign(Error('Evidence queue full (fixture)'), { code: 'EVIDENCE_UNAVAILABLE' }); } return original(...args); });
    const a = await h.send(h.target.id, 'A');
    await waitFor(() => a.delivery === 'held' && h.managed.custody.get(h.target.id)?.state === 'released');
    // send speed (2026-11-12): its runtime started beside the look, waited for its input through the tries, and was ended
    // with nothing sent; its custody is released as never submitted
    expect(waits).toEqual([23, 46, 70]); expect(looks).toBe(4); expect(h.runtime.calls).toHaveLength(1); expect(h.runtime.calls[0]!.closed).toBe(true); expect(h.runtime.inputs).toEqual([]);
    expect(h.managed.custody.get(h.target.id)).toMatchObject({ actionId: a.id, submitted: false });
    expect(a).toMatchObject({ stage: 'terminal', failureCode: 'EVIDENCE_UNAVAILABLE', refusedBeforeInput: true });
    expect(a.error).toMatch(/^Lattice Aspect could not look at this repository before the turn: 4 tries over \d+ s got no answer \(Evidence queue full \(fixture\)\)\. Nothing was sent\. Press Retry when the repository can be read\.$/);
    await new Promise(resolve => timer(resolve, 250)); expect(looks).toBe(4); // held: nothing tries again by itself
    // Retry is the owner's for his own send only: not the outbox's, a room's, Aura's or an Orchestrator's, nor one whose runtime
    // started unless a check before its input refused it (refusedBeforeInput)
    expect(retryableHold(a)).toBe(true);
    for (const other of [{ dispatchId: 'fixture-dispatch' }, { messageOrigin: 'room' as const }, { key: `room:${randomUUID()}` }, { messageOrigin: 'aura' as const }, { key: `orch-msg:${randomUUID()}` }, { generation: 'fixture-generation', refusedBeforeInput: undefined }]) expect(retryableHold({ ...a, ...other })).toBe(false);
    unavailable = false; h.managed.retryHeld(a.id);
    await waitFor(() => h.runtime.calls.length === 2); await h.runtime.calls[1]!.sink.beforeSubmit?.(); await h.runtime.input(1); h.runtime.calls[1]!.finish({ state: 'finished' }); await waitFor(() => !(h.managed as any).handles.size);
    expect(h.runtime.inputs).toEqual(['A']); expect(a).toMatchObject({ delivery: 'acknowledged', failureCode: undefined });
    expect(() => h.managed.retryHeld(a.id)).toThrow(/Only your own message held because its repository could not be looked at/);
  });
  it('an outbox delivery held that way is not retried in place: it is not sent, and its text is restored to send it again', async () => {
    // the one wait is longer than handoff()'s 50 ms look for the action, so that look finds it before the delivery settles
    const h = fixture(provider, { observationRetry: { firstMs: 200, maxMs: 200, tries: 1 } });
    vi.spyOn(evidence, 'treeEvidence').mockImplementation(async () => { throw Object.assign(Error('Evidence queue full (fixture)'), { code: 'EVIDENCE_UNAVAILABLE' }); });
    const { d, action } = await handoff(h);
    await waitFor(() => action.delivery === 'held');
    expect(action.error).toMatch(/^Lattice Aspect could not look at this repository before the turn: 2 tries over \d+ s got no answer \(Evidence queue full \(fixture\)\)\. Nothing was sent\. Restore its text to send it again when the repository can be read\.$/);
    expect(() => h.managed.retryHeld(action.id)).toThrow(/Restore its text to send it again/);
    await waitFor(() => h.ctx.orchestration.view(d.id).state === 'failed');
    expect(h.ctx.orchestration.view(d.id).stateReason).toMatch(/^Not sent: Lattice Aspect could not look at this repository before the turn/);
    // send speed (2026-11-12): its runtime started beside the look and was ended with nothing sent
    expect(h.runtime.calls.length).toBeLessThanOrEqual(1); expect(h.runtime.inputs).toEqual([]);
  });
  it('a final pre-input observation that keeps failing holds the send after its tries, and nothing is submitted', async () => {
    const h = fixture(provider, { observationRetry: { firstMs: 10, maxMs: 20, tries: 2 } }), { action } = await handoff(h); await waitFor(() => h.runtime.calls.length === 1);
    vi.spyOn(evidence, 'recordedEvidence').mockImplementation(async () => { throw Object.assign(Error('Temporary observation unavailable'), { code: 'EVIDENCE_UNAVAILABLE' }); });
    const input = (async () => { await h.runtime.calls[0]!.sink.beforeSubmit?.(); await h.runtime.input(); })();
    await expect(input).rejects.toThrow(/^Lattice Aspect could not look at the approved repository before input: 3 tries got no answer \(Temporary observation unavailable\)\. Nothing was submitted\.$/);
    expect(action).toMatchObject({ delivery: 'held', failureCode: 'EVIDENCE_UNAVAILABLE', stage: 'terminal' }); expect(h.runtime.inputs).toHaveLength(0);
    h.runtime.calls[0]!.finish({ state: 'failed', error: 'Synthetic: input withheld' });
  });
  // Second review of 2026-11-11: Retry skipped the refusals send() makes, so it could start a turn in a conversation the
  // service deliberately blocks. Each refusal now holds for Retry and for every launch of a queued send.
  const heldSend = async (h: ReturnType<typeof fixture>, text = 'A') => {
    const original = evidence.treeEvidence; let unavailable = true;
    vi.spyOn(evidence, 'treeEvidence').mockImplementation(async (...args) => { if (unavailable) throw Object.assign(Error('Evidence queue full (fixture)'), { code: 'EVIDENCE_UNAVAILABLE' }); return original(...args); });
    // held once its runtime (started beside the look, send speed 2026-11-12) has been ended and its custody released
    const a = await h.send(h.target.id, text); await waitFor(() => a.delivery === 'held' && h.managed.custody.get(h.target.id)?.state === 'released' && !(h.managed as any).handles.size); unavailable = false;
    expect(retryableHold(a)).toBe(true); return a;
  };
  const refusals: Array<[string, (h: ReturnType<typeof fixture>) => void, RegExp]> = [
    ['managed execution switched off', h => { h.config.providers.allowManagedSessions = false; }, /^Managed agents are turned off on this PC.*restart the app\.$/],
    ['a conversation the Claude app holds', h => { (h.managed as any).deps.bridge = { assertWritable: () => { throw Object.assign(Error('The Claude app holds this conversation (fixture).'), { code: 'CONFLICT' }); } }; }, /^The Claude app holds this conversation \(fixture\)\.$/],
    ['a native identity that could not be saved', h => { h.deps.operations.mutate(() => { h.target.binding.nativeIdentityRequired = true; h.target.binding.nativeId = undefined; }); }, /Continuation is blocked to prevent a replacement thread/],
    ['an unresolved outcome', h => { h.deps.operations.mutate(() => { h.target.execution = 'unknown'; }); }, /unresolved execution outcome\. No new turn was sent\./],
    ['an archived record', h => { h.deps.operations.mutate(() => { h.target.archivedAt = new Date().toISOString(); }); }, /This record is archived/],
    ['custody not resolved', h => { h.managed.custody.reserve(h.target, 'fixture-other-action', 'fixture-generation'); }, /^Check Unfinished programs for this conversation before sending another message\.$/],
  ];
  it.each(refusals)('Retry is refused where send() refuses a turn: %s', async (_, block, why) => {
    const h = fixture(provider, { observationRetry: { firstMs: 5, maxMs: 5, tries: 1 } }), a = await heldSend(h);
    block(h);
    expect(() => h.managed.retryHeld(a.id)).toThrow(why);
    await expect(h.managed.send(h.target.id, { idempotencyKey: randomUUID(), text: 'B' })).rejects.toThrow(why); // send() says the same
    await new Promise(resolve => setTimeout(resolve, 50));
    // only the held attempt's own runtime (send speed: started beside its look, ended with nothing sent) was ever started
    expect(a).toMatchObject({ delivery: 'held', failureCode: 'EVIDENCE_UNAVAILABLE' }); expect(h.runtime.calls).toHaveLength(1); expect(h.runtime.inputs).toEqual([]);
  });
  it('a queued send launched where the conversation now refuses a turn is held with the reason, and nothing starts', async () => {
    // send speed (2026-11-12): a look that gets no answer is tried again in place, so no relaunch comes through here; a send
    // queued behind a running turn is the queued launch that meets the refusal
    const h = fixture(provider);
    const running = await h.send(h.target.id, 'Running'); await h.runtime.calls[0]!.sink.beforeSubmit?.(); await h.runtime.input();
    const a = await h.send(h.target.id, 'A'); expect(a.delivery).toBe('pending');
    h.config.providers.allowManagedSessions = false;
    h.runtime.calls[0]!.finish({ state: 'finished' });
    await waitFor(() => a.delivery === 'held');
    expect(running.delivery).toBe('acknowledged');
    expect(a).toMatchObject({ stage: 'terminal', failureCode: 'UNAVAILABLE', error: 'Managed agents are turned off on this PC. Ask the person who set up Lattice Aspect to enable them in its settings file, then restart the app.' });
    expect(retryableHold(a)).toBe(false); expect(h.runtime.calls).toHaveLength(1); expect(h.target.execution).toBe('finished');
  });
  // Second review of 2026-11-11: Retry stayed offered after the owner restored the held text and sent it again.
  it('restoring a held send\'s text, or a newer send of the same text, ends its Retry, so it cannot go out twice', async () => {
    const h = fixture(provider, { observationRetry: { firstMs: 5, maxMs: 5, tries: 1 } }), app = createApp(h.ctx);
    const restored = await heldSend(h, 'A');
    const read = await call(app, 'GET', `/api/managed/actions/${restored.id}/restore`);
    expect(read.status).toBe(200); expect(read.json.text).toBe('A'); expect(restored.restoredAt).toBeTruthy();
    expect(retryableHold(restored)).toBe(false); expect(() => h.managed.retryHeld(restored.id)).toThrow(/not restored or sent again/);
    vi.restoreAllMocks();
    const replaced = await heldSend(h, 'B');
    expect(retryableHold(replaced, [...h.deps.operations.state.managed.actions, { id: 'other', kind: 'send', sessionId: h.target.id, createdAt: '9999-01-01T00:00:00.000Z', text: 'C' }])).toBe(true);
    // send speed (2026-11-12): each held attempt started its own runtime beside its look, ended with nothing sent
    const again = await h.send(h.target.id, ' B '); await waitFor(() => h.runtime.calls.length === 3);
    expect(again.id).not.toBe(replaced.id);
    expect(retryableHold(replaced, h.deps.operations.state.managed.actions)).toBe(false); expect(() => h.managed.retryHeld(replaced.id)).toThrow(/not restored or sent again/);
    await h.runtime.calls[2]!.sink.beforeSubmit?.(); await h.runtime.input(2); h.runtime.calls[2]!.finish({ state: 'finished' }); await waitFor(() => !(h.managed as any).handles.size);
    expect(h.runtime.calls).toHaveLength(3); expect(h.runtime.inputs).toEqual([h.runtime.calls[2]!.spec.text]);
  });
  // Second review of 2026-11-11: the wait between looks before input outlived the turn. A Stop ends it at once, and nothing
  // rewrites what the turn's end recorded afterwards.
  it('a Stop during the wait between looks before input ends it at once, and nothing is rewritten afterwards', async () => {
    const h = fixture(provider, { observationRetry: { firstMs: 300, maxMs: 300, tries: 5 } }), { action } = await handoff(h); await waitFor(() => h.runtime.calls.length === 1);
    vi.spyOn(evidence, 'recordedEvidence').mockImplementation(async () => { throw Object.assign(Error('Temporary observation unavailable'), { code: 'EVIDENCE_UNAVAILABLE' }); });
    const input = (async () => { await h.runtime.calls[0]!.sink.beforeSubmit?.(); await h.runtime.input(); })(); void input.catch(() => undefined);
    await waitFor(() => action.failureCode === 'EVIDENCE_UNAVAILABLE'); // its first look got no answer: the next in 300 ms
    await h.managed.interrupt(h.target.id);
    await expect(input).rejects.toThrow(/cancelled before input/);
    await waitFor(() => h.managed.get(h.target.id).execution === 'interrupted');
    const settled = { delivery: action.delivery, failureCode: action.failureCode, error: action.error, stage: action.stage };
    expect(settled).toEqual({ delivery: 'held', failureCode: 'CANCELLED', error: 'Repository observation cancelled before input.', stage: 'terminal' });
    await new Promise(resolve => setTimeout(resolve, 700)); // past the next look's time
    expect({ delivery: action.delivery, failureCode: action.failureCode, error: action.error, stage: action.stage }).toEqual(settled);
    expect(h.runtime.inputs).toHaveLength(0);
  });
  it('a turn that ends by itself during the wait between looks before input keeps what its end recorded', async () => {
    const h = fixture(provider, { observationRetry: { firstMs: 300, maxMs: 300, tries: 5 } }), { action } = await handoff(h); await waitFor(() => h.runtime.calls.length === 1);
    vi.spyOn(evidence, 'recordedEvidence').mockImplementation(async () => { throw Object.assign(Error('Temporary observation unavailable'), { code: 'EVIDENCE_UNAVAILABLE' }); });
    const input = (async () => { await h.runtime.calls[0]!.sink.beforeSubmit?.(); await h.runtime.input(); })(); void input.catch(() => undefined);
    await waitFor(() => action.failureCode === 'EVIDENCE_UNAVAILABLE');
    h.runtime.calls[0]!.finish({ state: 'failed', error: 'Synthetic: the runtime ended before input' });
    await expect(input).rejects.toThrow(/cancelled before input/);
    await waitFor(() => !!action.terminalResult);
    const settled = { delivery: action.delivery, failureCode: action.failureCode, error: action.error, terminal: action.terminalResult?.state };
    expect(settled).toMatchObject({ delivery: 'failed', terminal: 'failed' }); expect(settled.failureCode).not.toBe('CANCELLED');
    await new Promise(resolve => setTimeout(resolve, 700));
    expect({ delivery: action.delivery, failureCode: action.failureCode, error: action.error, terminal: action.terminalResult?.state }).toEqual(settled);
    expect(h.runtime.inputs).toHaveLength(0);
  });
  it('late identification after cooperative release and completed Quit cannot write or resurrect custody', async () => {
    const h = fixture(provider), action = await h.send(h.target.id, 'A'), sink = h.runtime.calls[0]!.sink;
    h.managed.cancel(action.id); await waitFor(() => !(h.managed as any).handles.size); await h.managed.shutdown();
    const writes = h.custodyWriter.mock.calls.length;
    sink.process?.({ pid: 123, executable: 'SYNTHETIC', createdAt: '2026-01-01', observed: 'same', observedAt: '2026-01-01' });
    expect(h.custodyWriter).toHaveBeenCalledTimes(writes); expect(h.managed.custody.get(h.target.id)?.state).toBe('released');
  });
  it('archived unresolved records remain discoverable and ordinary archive succeeds only after recovery', async () => {
    const h = fixture(provider), action = await h.send(h.target.id, 'A');
    expect(() => h.managed.archive(h.target.id)).toThrow(/Unfinished programs/); await h.runtime.input(); h.runtime.calls[0]!.finish({ state: 'unknown' }); await waitFor(() => h.managed.custody.get(h.target.id)?.state === 'cleanup-pending');
    h.deps.operations.mutate(() => { h.target.archivedAt = new Date().toISOString(); }); await h.managed.shutdown().catch(() => undefined);
    const current = reboot(h); expect(current.list().map(s => s.id)).toContain(h.target.id); expect(() => current.archive(h.target.id)).toThrow(/Unfinished programs/);
    const held = current.custody.get(h.target.id)!; current.attestCustody(h.target.id, action.id, held.revision, 'Synthetic scope inspected and all writers ended.', true); current.verdict(h.target.id, action.id, 'not-delivered', 'Synthetic reviewed refusal');
    current.archive(h.target.id); expect(current.list().map(s => s.id)).not.toContain(h.target.id);
  });
  it('first-turn known identity survives refusal and three restarts before a deliberate same-session retry', async () => {
    const h = fixture(provider); await h.send(h.target.id, 'refuse A'); const native = `native-${h.target.id}`, call = h.runtime.calls[0]!;
    call.sink.identified?.(native, provider === 'claude' ? { nativeIdentityReserved: true } : undefined); call.finish({ state: 'failed', error: 'Synthetic preflight refusal' }); await waitFor(() => !(h.managed as any).handles.size); await h.managed.shutdown();
    let current = h.managed;
    for (let boot = 0; boot < 3; boot++) { current = reboot(h); expect(current.get(h.target.id).binding).toMatchObject({ nativeId: native, nativeIdentityRequired: false }); expect(current.get(h.target.id).binding.nativeIdentityReserved).toBe(provider === 'claude' ? true : undefined); if (boot < 2) await current.shutdown(); }
    await current.send(h.target.id, { idempotencyKey: randomUUID(), text: 'deliberate B' }); expect(h.runtime.calls[1]!.spec.nativeId).toBe(native); await h.runtime.input(1); h.runtime.calls[1]!.finish({ state: 'finished' }); await waitFor(() => !(current as any).handles.size); expect(current.get(h.target.id).binding.nativeIdentityReserved).toBeUndefined();
  });
});

it('owned handles preserve cooperative, SDK/direct forced, and late-after-timeout cleanup causes', async () => {
  const child = () => Object.assign(new EventEmitter(), { stdin: new PassThrough(), kill: vi.fn(function(this: EventEmitter) { this.emit('close', null, 'SIGTERM'); return true; }) });
  const cooperative = child(), normal = ownedProcess(cooperative as any, 10); cooperative.emit('close', 0, null); await normal.exited; expect(normal.cleanupCause()).toBe('cooperative');
  const forced = child(), end = ownedProcess(forced as any, 10); forced.kill(); await end.exited; expect(end.cleanupCause()).toBe('forced');
  vi.useFakeTimers(); const late = child(), owner = ownedProcess(late as any, 10), closing = owner.close().catch(error => error);
  await vi.advanceTimersByTimeAsync(11); expect(await closing).toBeInstanceOf(Error); late.emit('close', 0, null); await owner.exited; expect(owner.cleanupCause()).toBe('timed-out'); expect(late.kill).not.toHaveBeenCalled();
});
