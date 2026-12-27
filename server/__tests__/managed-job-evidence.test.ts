import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as Evidence from '../lib/evidence.js';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN CUSTODY FIXTURES'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
// The repository observation the service makes once a turn's result is in (finished(): repositoryEvidence, the evidence
// worker running Git), held for as long as a test says: the service's own recording of a result, at any length.
const evidence = vi.hoisted(() => ({ hold: undefined as Promise<void> | undefined, release: undefined as (() => void) | undefined, held: 0 }));
vi.mock('../lib/evidence.js', async original => {
  const real = await original<typeof Evidence>();
  return { ...real, treeEvidence: async (...args: Parameters<typeof real.treeEvidence>) => { if (evidence.hold) { evidence.held++; await evidence.hold; } return real.treeEvidence(...args); } };
});
import { RuntimeCustody, type ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { runtimeJobs } from '../agents/managed/runtime-job.js';
import { writeDurable } from '../orchestration/store.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { ManagedSession, OwnedProcessIdentity, RuntimeCleanupCause, RuntimeTree } from '../../shared/unified.js';
import { emptyManaged } from '../../shared/unified.js';
import { testApp, tmpDir, waitFor } from './helpers.js';

/**
 * Herdr H1 (2026-11-06): a generation's own Windows job as custody evidence. No real processes: each handle reports the
 * job evidence owned-process.ts records at exit (tree().atExit); runtime-job.test.ts measures that evidence for real.
 */
const identity: OwnedProcessIdentity = { pid: 700001, createdAt: '133700000000000001', executable: 'C:\\synthetic\\runtime.exe' };
const survivor = { pid: 700002, createdAt: '133700000000000002', executable: 'C:\\synthetic\\dev-server.exe', role: 'other' as const, appContainer: false, parentAlive: false, reason: 'still running in the job of this generation when its runtime exited' };
const tree = (live: number): RuntimeTree => ({ job: 'attached', atExit: { live, at: new Date().toISOString(), ...(live ? { survivors: [survivor] } : {}) } });
afterEach(() => { vi.restoreAllMocks(); });

class EvidenceRuntime implements RuntimeAdapter {
  id = 'job-evidence'; evidence?: RuntimeTree; cause: RuntimeCleanupCause = 'unexpected';
  calls: Array<{ spec: RuntimeSpec; sink: RuntimeSink; finish: (r: Awaited<RuntimeHandle['done']>) => void; exit: () => void }> = [];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
    this.calls.push({ spec, sink, finish, exit });
    // close never sees the runtime exit by itself: the exit comes later, unclean, with the job evidence of that moment.
    return { generation: spec.generation!, done, exited, cleanupCause: () => this.cause, tree: () => this.evidence, close: async () => { throw Error('runtime exit not yet observed'); }, interrupt: async () => { finish({ state: 'interrupted' }); return 'fixture'; } };
  }
  // as every real adapter does: submitted after beforeSubmit, where the checks that guard input are joined
  async begin() { const c = this.calls.at(-1)!; c.sink.process?.(identity); await c.sink.beforeSubmit?.(); c.sink.stage?.('submission-begun'); c.sink.identified?.(`native-${c.spec.osId}`); c.sink.acknowledged(`turn-${c.spec.actionId}`); }
}
function fixture() {
  const h = testApp(), runtime = new EvidenceRuntime(); h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd); h.ctx.store.state.projects.push({ id: 'fixture-project', name: 'Fixture', rootPath: cwd, archived: false } as any);
  const deps = { config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: runtime, codex: runtime }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector };
  const managed = new ManagedSessions(deps); h.ctx.agents.managed = managed;
  const s = managed.create({ provider: 'codex', projectId: 'fixture-project', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'workspace', trustRuntime: true } });
  const stop = async () => { for (const name of ['idleTimers', 'watchdogs', 'cleanupRetries'] as const) for (const timer of (managed as any)[name].values()) clearTimeout(timer); clearTimeout((managed as any).flushTimer); };
  return { ...h, runtime, managed, s, stop };
}
async function turn(f: ReturnType<typeof fixture>, result: Awaited<RuntimeHandle['done']>, evidence: RuntimeTree | undefined) {
  const a = await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await f.runtime.begin();
  f.runtime.calls.at(-1)!.finish(result);
  await waitFor(() => f.managed.custody.get(f.s.id)?.state === 'cleanup-pending' && !!f.managed.custody.get(f.s.id)?.turn);
  f.runtime.evidence = evidence; f.runtime.calls.at(-1)!.exit();
  await waitFor(() => !!f.managed.custody.get(f.s.id)?.cleanupCause);
  return { a, record: f.managed.custody.get(f.s.id)! };
}

describe('job emptiness at exit as custody evidence (service)', () => {
  it('a completed turn whose job is empty at an unclean exit releases custody with no attestation and nothing unresolved', async () => {
    const f = fixture(), { record } = await turn(f, { state: 'finished' }, tree(0));
    expect(record).toMatchObject({ state: 'released', descendants: 'runtime-cleanup', cleanupCause: 'unexpected', tree: { job: 'attached', atExit: { live: 0 } } });
    expect(record.attestation).toBeUndefined();
    // "job empty", never "nothing left": an explicit breakaway is invisible to the job.
    expect(record.detail).toMatch(/none of the programs it started still running/); expect(record.detail).toMatch(/wouldn't show up in this check/); expect(record.detail).not.toMatch(/unresolved/i);
    expect(() => f.managed.custody.assertWriter(f.s.cwd)).not.toThrow();
    await f.stop();
  });
  it('a surviving member keeps custody unconfirmed: the next send needs an attestation', async () => {
    const f = fixture(), { a, record } = await turn(f, { state: 'finished' }, tree(1));
    expect(record).toMatchObject({ state: 'cleanup-pending', descendants: 'unresolved' });
    expect(record.tree?.atExit?.survivors?.[0]).toMatchObject({ pid: survivor.pid, reason: expect.stringMatching(/still running/) });
    await expect(f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'next' })).rejects.toThrow(/Check Unfinished programs/);
    f.managed.attestCustody(f.s.id, a.id, record.revision, 'Ended the synthetic dev server and checked the folder.', true);
    expect(f.managed.custody.get(f.s.id)?.state).toBe('attested');
    await f.stop();
  });
  it('an empty job after a turn whose result is unknown still needs attestation', async () => {
    const f = fixture(), { record } = await turn(f, { state: 'unknown', error: 'exited without reporting a result' }, tree(0));
    expect(record).toMatchObject({ state: 'cleanup-pending', descendants: 'unresolved' });
    await f.stop();
  });
  it('a runtime without a job, or a job that could not be read at exit, still needs attestation', async () => {
    for (const evidence of [undefined, { job: 'unavailable' as const }, { job: 'attached' as const }]) {
      const f = fixture(), { record } = await turn(f, { state: 'finished' }, evidence);
      expect(record).toMatchObject({ state: 'cleanup-pending', descendants: 'unresolved' });
      await f.stop();
    }
  });
  it('Stop: an interrupted turn whose job was ended and is empty releases on that evidence', async () => {
    const f = fixture(), { record } = await turn(f, { state: 'interrupted' }, tree(0));
    expect(record).toMatchObject({ state: 'released', descendants: 'runtime-cleanup', turn: { state: 'interrupted' } });
    await f.stop();
  });
});

/**
 * The owner’s decision (2026-11-06): Stop, Quit, the watchdog and the idle limit may end a runtime by force after a bounded
 * graceful-exit period, only when its exact identity and its own job are verified; otherwise nothing is ended and custody
 * stays unresolved with the reason. A normal finish never forces anything. Grace shortened to 200 ms here.
 */
class StopRuntime implements RuntimeAdapter {
  id = 'stop-runtime'; job: 'attached' | 'unavailable' = 'attached'; ignoresInterrupt = true; endCalls = 0;
  /** It does not exit when closed, even with its result in (so Quit consults its forced end). */
  closeFails = false;
  /** Its forced end finds it already gone (its exit still being observed, as owned-process.ts end() returns when closed). */
  endFindsItGone = false;
  /** Its forced end fails (the job broker refused to end its job). */
  endFails = false;
  /** Its forced end could end only the runtime itself (its job not ended: gone with a broker no other took it back from, or
   * its end refused), so its tree does not say it ended the whole job (owned-process.ts endedJob; the spawn package's second
   * review, B2). */
  endsOnlyRuntime = false;
  /** Called as the service asks it to close, before it answers. */
  beforeClose?: () => void;
  calls: Array<{ spec: RuntimeSpec; sink: RuntimeSink; finish: (r: Awaited<RuntimeHandle['done']>) => void; exit: () => void }> = [];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void, result: Awaited<RuntimeHandle['done']> | undefined, forced = false;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = value => { result ??= value; r(value); }; }), exited = new Promise<void>(r => { exit = r; });
    let tree: RuntimeTree = { job: this.job };
    this.calls.push({ spec, sink, finish, exit });
    return {
      generation: spec.generation!, done, exited, tree: () => tree, cleanupCause: () => forced ? 'forced' : 'cooperative',
      // Asked to close, a runtime with its result in exits; one still in its turn does not. Like Codex's app server, it exits
      // only when closed.
      close: async () => { this.beforeClose?.(); if (!result || this.closeFails) throw Error(result ? 'runtime does not exit when closed.' : 'runtime still in its turn'); tree = { job: this.job, ...(this.job === 'attached' ? { atExit: { live: 0, at: new Date().toISOString() } } : {}) }; exit(); },
      interrupt: async () => { if (!this.ignoresInterrupt) finish({ state: 'interrupted' }); return 'receipt'; },
      // as owned-process.ts end() reports it: a job it could end is ended whole (endedJob)
      endOwned: async () => { this.endCalls++; if (this.endFails) throw Error('job end refused (fixture).'); if (this.endFindsItGone) return; forced = true; tree = { job: this.job, atExit: { live: 0, at: new Date().toISOString() }, ...(this.job === 'attached' && !this.endsOnlyRuntime ? { endedJob: true } : {}) }; finish({ state: 'interrupted', error: 'Ended by force.' }); exit(); },
    };
  }
  // as every real adapter does: submitted after beforeSubmit, where the checks that guard input are joined
  async begin() { const c = this.calls.at(-1)!; c.sink.process?.(identity); await c.sink.beforeSubmit?.(); c.sink.stage?.('submission-begun'); c.sink.identified?.(`native-${c.spec.osId}`); c.sink.acknowledged(`turn-${c.spec.actionId}`); }
}
function stopFixture(job: 'attached' | 'unavailable', ignoresInterrupt = true) {
  const h = testApp(), runtime = new StopRuntime(); runtime.job = job; runtime.ignoresInterrupt = ignoresInterrupt; h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd); h.ctx.store.state.projects.push({ id: 'fixture-project', name: 'Fixture', rootPath: cwd, archived: false } as any);
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: runtime, codex: runtime }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector, forcedEndGraceMs: 200 });
  h.ctx.agents.managed = managed;
  const s = managed.create({ provider: 'codex', projectId: 'fixture-project', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'workspace', trustRuntime: true } });
  const stop = async () => { for (const name of ['idleTimers', 'watchdogs', 'cleanupRetries'] as const) for (const timer of (managed as any)[name].values()) clearTimeout(timer); clearTimeout((managed as any).flushTimer); };
  return { ...h, runtime, managed, s, stop };
}
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** Holds the service's next repository observations (the one after a turn's result) until release(). */
function holdEvidence() {
  evidence.release?.(); evidence.held = 0;
  let open!: () => void; evidence.hold = new Promise<void>(resolve => { open = resolve; });
  evidence.release = () => { evidence.hold = undefined; evidence.release = undefined; open(); };
  return { count: () => evidence.held, release: () => evidence.release?.() };
}
afterEach(() => { evidence.release?.(); });
/** The forced-end decisions the service makes in the background (forceAfterGrace after a Stop, forceOnQuit at Quit), as the
 * promises they return: a test waits on the decision itself, never on a pause of its own. */
function decisions(managed: ManagedSessions, method: 'forceAfterGrace' | 'forceOnQuit') {
  const spy = vi.spyOn(managed as any, method);
  return async () => { await waitFor(() => spy.mock.results.length > 0); return Promise.all(spy.mock.results.map(r => r.value)); };
}
describe('forced end after the grace period (the owner, 2026-11-06)', () => {
  it('Stop on a runtime that neither reports a result nor exits within the grace period ends its verified job, and custody says so', async () => {
    const f = stopFixture('attached'); await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await f.runtime.begin();
    await waitFor(() => f.s.execution === 'running');
    const decided = decisions(f.managed, 'forceAfterGrace');
    await f.managed.interrupt(f.s.id);
    expect(f.runtime.endCalls).toBe(0); // nothing before the grace period
    await decided();
    expect(f.runtime.endCalls).toBe(1);
    await waitFor(() => f.managed.custody.get(f.s.id)?.state === 'released');
    const record = f.managed.custody.get(f.s.id)!;
    expect(record).toMatchObject({ descendants: 'runtime-cleanup', cleanupCause: 'forced', turn: { state: 'interrupted' } });
    expect(record.detail).toMatch(/^Force-stopped \(Stop\): the AI tool hadn’t finished or closed 200 ms after it was asked to stop, so the app force-stopped it and everything it started\./);
    expect(record.detail).toMatch(/none of the programs it started still running/); expect(record.detail).toMatch(/wouldn't show up in this check/);
    await f.stop();
  });
  // the spawn package's second review, B2: the note says only what was done
  it('a forced end that could end only the runtime itself (its job not ended) says that, never that the whole job was ended', async () => {
    const f = stopFixture('attached'); f.runtime.endsOnlyRuntime = true;
    await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await f.runtime.begin();
    await waitFor(() => f.s.execution === 'running');
    const decided = decisions(f.managed, 'forceAfterGrace');
    await f.managed.interrupt(f.s.id);
    await decided();
    expect(f.runtime.endCalls).toBe(1);
    await waitFor(() => f.managed.custody.get(f.s.id)?.state === 'released');
    const record = f.managed.custody.get(f.s.id)!;
    expect(record.detail).toMatch(/^Force-stopped \(Stop\): the AI tool hadn’t finished or closed 200 ms after it was asked to stop, so the app force-stopped it\. The programs it started couldn’t be stopped with it\./);
    expect(record.detail).not.toMatch(/and everything it started/);
    await f.stop();
  });
  it('Stop on a runtime without a job of its own ends nothing and keeps custody unresolved with the reason', async () => {
    const f = stopFixture('unavailable'); await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await f.runtime.begin();
    await waitFor(() => f.s.execution === 'running');
    await f.managed.interrupt(f.s.id);
    await waitFor(() => f.managed.custody.get(f.s.id)?.state === 'cleanup-pending');
    expect(f.runtime.endCalls).toBe(0);
    expect(f.managed.custody.get(f.s.id)).toMatchObject({ descendants: 'unresolved' });
    expect(f.managed.custody.get(f.s.id)?.detail).toMatch(/still running .* couldn’t confirm it’s the program it started \(Windows couldn’t group its programs together\), so it didn’t force it to stop/);
    f.runtime.calls[0]!.finish({ state: 'interrupted' }); await f.stop();
  });
  // 2026-11-11: this used to fail on a busy PC. The runtime had stopped at once, but it can exit only once the service closes
  // it, and the service closes it only after recording the result (custody, history, a Git observation, the state); when
  // that recording outlasted the grace, the runtime was ended by force and custody said it "had not exited".
  it('Stop on a runtime that stops within the grace period forces nothing, however long the service then takes to record its result', async () => {
    const f = stopFixture('attached', false); await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await f.runtime.begin();
    await waitFor(() => f.s.execution === 'running');
    const held = holdEvidence(), decided = decisions(f.managed, 'forceAfterGrace');
    await f.managed.interrupt(f.s.id); // the runtime reports its result inside the interrupt
    await waitFor(() => held.count() === 1); // the service is recording that result, and has not closed the runtime
    await decided();
    expect(f.runtime.endCalls).toBe(0);
    expect(f.managed.custody.get(f.s.id)).toMatchObject({ state: 'owned', turn: { state: 'interrupted' } });
    held.release();
    await waitFor(() => f.managed.custody.get(f.s.id)?.state === 'released');
    const record = f.managed.custody.get(f.s.id)!;
    expect(record).toMatchObject({ cleanupCause: 'cooperative', descendants: 'runtime-cleanup', turn: { state: 'interrupted' } });
    expect(record.detail).toMatch(/^The app saw the AI tool disconnect and exit normally\./); expect(record.detail).not.toMatch(/Force-stopped/);
    expect(f.runtime.endCalls).toBe(0);
    await f.stop();
  });
  it('a turn that ends with an error or an unknown outcome within the grace period has stopped too: nothing is forced', async () => {
    for (const result of [{ state: 'failed' as const, error: 'synthetic failure' }, { state: 'unknown' as const, error: 'synthetic: ended without a result' }]) {
      const f = stopFixture('attached'); await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await f.runtime.begin();
      await waitFor(() => f.s.execution === 'running');
      const held = holdEvidence(), decided = decisions(f.managed, 'forceAfterGrace');
      await f.managed.interrupt(f.s.id); // ignored: the runtime answers with a result of its own
      f.runtime.calls[0]!.finish(result);
      await waitFor(() => held.count() === 1);
      await decided();
      expect(f.runtime.endCalls).toBe(0);
      held.release();
      await waitFor(() => !!f.managed.custody.get(f.s.id)?.cleanupCause);
      const record = f.managed.custody.get(f.s.id)!;
      expect(record).toMatchObject({ cleanupCause: 'cooperative', turn: { state: result.state } }); expect(record.detail).not.toMatch(/Force-stopped/);
      // a failure is a known result and releases; an unknown one still needs attestation, as ever
      expect(record.state).toBe(result.state === 'failed' ? 'released' : 'cleanup-pending');
      expect(f.runtime.endCalls).toBe(0);
      await f.stop();
    }
  });
  it('a finished turn whose result is still being recorded is never ended by force: not by the pause\'s force level, not at Quit', async () => {
    const f = stopFixture('attached'); f.runtime.closeFails = true;
    const a = await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await f.runtime.begin();
    await waitFor(() => f.s.execution === 'running');
    const held = holdEvidence();
    f.runtime.calls[0]!.finish({ state: 'finished' });
    await waitFor(() => held.count() === 1);
    // the pause's list says its turn has ended, and its forced end is refused with the reason
    expect(f.managed.work()).toMatchObject([{ actionId: a.id, phase: 'running', ended: true }]);
    expect(f.managed.forcePlan(f.s.id)).toEqual({ ok: false, why: 'its reply finished, and a finished reply is never force-stopped' });
    expect(await f.managed.forceEnd(f.s.id, 'a test')).toEqual({ ended: false, why: 'its reply finished, and a finished reply is never force-stopped' });
    // Quit: the runtime does not exit when closed, and is still not ended by force
    const quitDecided = decisions(f.managed, 'forceOnQuit'), quitting = f.managed.shutdown();
    expect(await quitDecided()).toEqual([false]);
    expect(f.runtime.endCalls).toBe(0);
    held.release();
    await expect(quitting).rejects.toThrow(/does not exit when closed/);
    expect(f.runtime.endCalls).toBe(0);
    expect(f.managed.custody.get(f.s.id)).toMatchObject({ state: 'cleanup-pending', turn: { state: 'finished' } });
    expect(f.managed.custody.get(f.s.id)?.detail).not.toMatch(/Force-stopped/);
    await f.stop();
  });
  // Review of 2026-11-11: once the runtime's result counts as its answer within the grace, Stop's promise must still hold
  // after it. A runtime that answers with its result and then does not exit when it is closed is ended as Quit ends one,
  // once that result is recorded, and never while it is being recorded.
  it('Stop on a runtime that reports its result and then does not exit when closed ends its verified job once the result is recorded, and custody says so', async () => {
    for (const result of [{ state: 'interrupted' as const }, { state: 'failed' as const, error: 'synthetic failure' }]) {
      const f = stopFixture('attached', result.state !== 'interrupted'); f.runtime.closeFails = true;
      await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await f.runtime.begin();
      await waitFor(() => f.s.execution === 'running');
      const held = holdEvidence(), decided = decisions(f.managed, 'forceAfterGrace'), closed = vi.spyOn(f.managed as any, 'forceAfterClose');
      await f.managed.interrupt(f.s.id); // an interrupted result comes inside the interrupt; a failure is the runtime's own answer
      if (result.state !== 'interrupted') f.runtime.calls[0]!.finish(result);
      await waitFor(() => held.count() === 1); // the service is recording that result
      await decided();
      expect(f.runtime.endCalls).toBe(0); // the result answered within the grace, and nothing is ended while it is recorded
      expect(closed).not.toHaveBeenCalled();
      held.release();
      await waitFor(() => closed.mock.results.length === 1);
      expect(await closed.mock.results[0]!.value).toEqual({ ended: true });
      expect(f.runtime.endCalls).toBe(1);
      await waitFor(() => f.managed.custody.get(f.s.id)?.state === 'released');
      const record = f.managed.custody.get(f.s.id)!;
      expect(record).toMatchObject({ cleanupCause: 'forced', descendants: 'runtime-cleanup', turn: { state: result.state } });
      // its turn ended with that state: the runtime's own result here, or one its adapter made up (a broken stream), alike
      expect(record.detail?.startsWith(`Force-stopped (Stop): its reply ended (${result.state}), but the AI tool didn’t close in time, so the app force-stopped it and everything it started.`)).toBe(true);
      expect(f.s.error ?? '').not.toMatch(/unconfirmed/);
      await f.stop();
    }
  });
  it('such a runtime without a job of its own is left running after its result, and custody says why', async () => {
    const f = stopFixture('unavailable', false); f.runtime.closeFails = true;
    await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await f.runtime.begin();
    await waitFor(() => f.s.execution === 'running');
    const closed = vi.spyOn(f.managed as any, 'forceAfterClose');
    await f.managed.interrupt(f.s.id);
    await waitFor(() => closed.mock.results.length === 1);
    expect(await closed.mock.results[0]!.value).toMatchObject({ ended: false });
    await waitFor(() => f.managed.custody.get(f.s.id)?.state === 'cleanup-pending');
    expect(f.runtime.endCalls).toBe(0);
    expect(f.managed.custody.get(f.s.id)).toMatchObject({ descendants: 'unresolved', turn: { state: 'interrupted' } });
    expect(f.managed.custody.get(f.s.id)?.detail).toBe('Stop asked this AI tool to stop. Its reply ended (interrupted), but the AI tool didn’t close in time (runtime does not exit when closed). The app couldn’t confirm it’s the program it started (Windows couldn’t group its programs together), so it didn’t stop anything. Check it, then confirm it has stopped.');
    f.runtime.calls[0]!.exit(); await f.stop();
  });
  // Review of 2026-11-11: a forced end that fails used to leave no trace; custody says it was attempted, and its error.
  it('a forced end of such a runtime that fails is said in custody, with its error', async () => {
    const f = stopFixture('attached', false); f.runtime.closeFails = true; f.runtime.endFails = true;
    await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await f.runtime.begin();
    await waitFor(() => f.s.execution === 'running');
    const closed = vi.spyOn(f.managed as any, 'forceAfterClose');
    await f.managed.interrupt(f.s.id);
    await waitFor(() => closed.mock.results.length === 1);
    expect(await closed.mock.results[0]!.value).toMatchObject({ ended: false });
    await waitFor(() => f.managed.custody.get(f.s.id)?.state === 'cleanup-pending');
    expect(f.runtime.endCalls).toBe(1);
    expect(f.managed.custody.get(f.s.id)?.detail).toBe('Stop asked this AI tool to stop. Its reply ended (interrupted), but the AI tool didn’t close in time (runtime does not exit when closed). The app tried to force-stop it but couldn’t confirm that worked: job end refused (fixture). Check it, then confirm it has stopped.');
    f.runtime.calls[0]!.exit(); await f.stop();
  });
  // Review of 2026-11-11: once the runtime has reported its result, a late record no longer sets the 30-minute idle limit
  // again, whose timer marks the turn's job to be ended before it asks the turn to stop.
  it('a record arriving after the runtime reported a finished turn does not set the idle limit again', async () => {
    const f = stopFixture('attached'); const a = await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await f.runtime.begin();
    await waitFor(() => f.s.execution === 'running');
    const idle = (f.managed as unknown as { idleTimers: Map<string, unknown> }).idleTimers, generation = f.runtime.calls[0]!.spec.generation!;
    f.runtime.calls[0]!.sink.raw?.({ type: 'progress' }); expect(idle.has(a.id)).toBe(true); // in its turn, a record sets it
    const held = holdEvidence();
    f.runtime.calls[0]!.finish({ state: 'finished' });
    await waitFor(() => held.count() === 1); // its result is being recorded; the turn still owns the conversation
    expect(idle.has(a.id)).toBe(false);
    f.runtime.calls[0]!.sink.raw?.({ type: 'late-progress' });
    expect(idle.has(a.id)).toBe(false); expect(runtimeJobs.isForced(generation)).toBe(false);
    held.release();
    await waitFor(() => f.managed.custody.get(f.s.id)?.state === 'released');
    expect(idle.has(a.id)).toBe(false); expect(runtimeJobs.isForced(generation)).toBe(false);
    await f.stop();
  });
  it('a turn that finishes after a Stop, and then does not exit when closed, is still never ended by force', async () => {
    const f = stopFixture('attached'); f.runtime.closeFails = true;
    await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await f.runtime.begin();
    await waitFor(() => f.s.execution === 'running');
    const decided = decisions(f.managed, 'forceAfterGrace'), closed = vi.spyOn(f.managed as any, 'forceAfterClose');
    await f.managed.interrupt(f.s.id); // ignored: the runtime finishes its turn anyway
    f.runtime.calls[0]!.finish({ state: 'finished' });
    await decided();
    await waitFor(() => closed.mock.results.length === 1);
    expect(await closed.mock.results[0]!.value).toEqual({ ended: false });
    await waitFor(() => f.managed.custody.get(f.s.id)?.state === 'cleanup-pending');
    expect(f.runtime.endCalls).toBe(0);
    expect(f.managed.custody.get(f.s.id)).toMatchObject({ turn: { state: 'finished' } });
    expect(f.managed.custody.get(f.s.id)?.detail).toMatch(/^The app couldn’t confirm that the AI tool closed: runtime does not exit when closed/);
    f.runtime.calls[0]!.exit(); await f.stop();
  });
  it('a Stop while a finished turn\'s result is being recorded is refused, and marks nothing of that turn to be ended', async () => {
    const f = stopFixture('attached'); await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await f.runtime.begin();
    await waitFor(() => f.s.execution === 'running');
    const held = holdEvidence(), generation = f.runtime.calls[0]!.spec.generation!;
    f.runtime.calls[0]!.finish({ state: 'finished' });
    await waitFor(() => held.count() === 1);
    await expect(f.managed.interrupt(f.s.id)).rejects.toMatchObject({ code: 'CONFLICT', message: 'Its reply has already finished, and the AI tool is closing. Nothing was stopped, and anything it left running keeps running.' });
    expect(runtimeJobs.isForced(generation)).toBe(false);
    held.release();
    await waitFor(() => f.managed.custody.get(f.s.id)?.state === 'released');
    expect(f.managed.custody.get(f.s.id)).toMatchObject({ cleanupCause: 'cooperative', turn: { state: 'finished' } });
    expect(f.runtime.endCalls).toBe(0); expect(runtimeJobs.isForced(generation)).toBe(false);
    await f.stop();
  });
  // Review of 2026-11-11: Claude, Grok and Hermes close themselves on their result, so their exit can come while the service
  // still records that result. The "after" observation of the repository is part of that record: the next turn may not
  // take the slot and the writer lock and start writing there before it is taken.
  it('a runtime that exits by itself while its result is being recorded keeps its slot and writer lock until that recording is done', async () => {
    const f = stopFixture('attached'), runner = f.ctx.providers.runner, reserve = runner.reserveManaged.bind(runner), released: string[] = [];
    vi.spyOn(runner, 'reserveManaged').mockImplementation((...args: Parameters<typeof reserve>) => { const release = reserve(...args); return () => { released.push('slot and lock'); release(); }; });
    await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await f.runtime.begin();
    await waitFor(() => f.s.execution === 'running');
    const held = holdEvidence();
    f.runtime.calls[0]!.finish({ state: 'finished' });
    await waitFor(() => held.count() === 1);
    f.runtime.calls[0]!.exit();
    await waitFor(() => f.managed.custody.get(f.s.id)?.state === 'released');
    expect(released).toEqual([]);
    held.release();
    await waitFor(() => released.length === 1);
    expect(released).toEqual(['slot and lock']);
    expect(f.managed.custody.get(f.s.id)).toMatchObject({ cleanupCause: 'cooperative', turn: { state: 'finished' } });
    await f.stop();
  });
  // Second check of 2026-11-11 (the full check's M8/M5 failure): the close fails, writing that failure fails too and seals the
  // service, and only then the runtime exits. Its slot, its writer lock and its custody must still go: no ordering of failures
  // may keep them after an actual exit.
  it('a runtime that exits after its close failed, and writing that failure failed too, still lets its slot, writer lock and custody go', async () => {
    const f = stopFixture('attached'); f.runtime.closeFails = true;
    const runner = f.ctx.providers.runner, reserve = runner.reserveManaged.bind(runner), released: string[] = [];
    vi.spyOn(runner, 'reserveManaged').mockImplementation((...args: Parameters<typeof reserve>) => { const release = reserve(...args); return () => { released.push('slot and lock'); release(); }; });
    await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await f.runtime.begin();
    await waitFor(() => f.s.execution === 'running');
    expect(runner.writerFor(f.s.cwd)).toBeDefined();
    f.runtime.beforeClose = () => { vi.spyOn(f.ctx.orchestration.store, 'save').mockImplementation(() => { throw Error('cleanup persistence failed (fixture)'); }); };
    const finishing = vi.spyOn(f.managed as any, 'finished');
    f.runtime.calls[0]!.finish({ state: 'finished' });
    await waitFor(() => finishing.mock.results.length === 1);
    await expect(finishing.mock.results[0]!.value).rejects.toThrow(/cleanup persistence failed/); // the recording of the failure itself failed
    expect(f.managed.custody.get(f.s.id)?.state).toBe('cleanup-pending'); expect(released).toEqual([]); // the runtime has not exited
    f.runtime.calls[0]!.exit();
    await waitFor(() => released.length === 1);
    expect(runner.writerFor(f.s.cwd)).toBeUndefined();
    expect(f.managed.custody.get(f.s.id)).toMatchObject({ state: 'released', turn: { state: 'finished' } });
    await f.stop();
  });
  it('a forced end that finds the runtime already gone is not recorded as one: custody says how it exited', async () => {
    const f = stopFixture('attached'); f.runtime.endFindsItGone = true;
    await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await f.runtime.begin();
    await waitFor(() => f.s.execution === 'running');
    const decided = decisions(f.managed, 'forceAfterGrace');
    await f.managed.interrupt(f.s.id);
    await decided();
    expect(f.runtime.endCalls).toBe(1); // asked for, and it ended nothing
    f.runtime.calls[0]!.finish({ state: 'interrupted' });
    await waitFor(() => f.managed.custody.get(f.s.id)?.state === 'released');
    const record = f.managed.custody.get(f.s.id)!;
    expect(record).toMatchObject({ cleanupCause: 'cooperative', turn: { state: 'interrupted' } });
    expect(record.detail).toMatch(/^The app saw the AI tool disconnect and exit normally\./); expect(record.detail).not.toMatch(/Force-stopped/);
    await f.stop();
  });
  it('a normal finish ends nothing', async () => {
    const f = stopFixture('attached'); await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await f.runtime.begin();
    f.runtime.calls[0]!.finish({ state: 'finished' });
    await waitFor(() => f.managed.custody.get(f.s.id)?.state === 'released'); await pause(400);
    expect(f.runtime.endCalls).toBe(0);
    expect(f.managed.custody.get(f.s.id)).toMatchObject({ cleanupCause: 'cooperative', turn: { state: 'finished' } });
    await f.stop();
  });
  it('Quit ends a verified runtime that does not exit, and leaves an unverified one unresolved', async () => {
    const owned = stopFixture('attached'); await owned.managed.send(owned.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await owned.runtime.begin();
    await waitFor(() => owned.s.execution === 'running');
    await owned.managed.shutdown();
    expect(owned.runtime.endCalls).toBe(1); expect(owned.managed.custody.get(owned.s.id)?.detail).toMatch(/^Force-stopped \(Quit\): the AI tool didn’t close in time after it was asked to, so the app force-stopped it and everything it started/);
    const unowned = stopFixture('unavailable'); await unowned.managed.send(unowned.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }); await unowned.runtime.begin();
    await waitFor(() => unowned.s.execution === 'running');
    await expect(unowned.managed.shutdown()).rejects.toThrow(/still in its turn/);
    expect(unowned.runtime.endCalls).toBe(0); expect(unowned.managed.custody.get(unowned.s.id)?.state).not.toBe('released');
    await owned.stop(); await unowned.stop();
  });
});

// Herdr H2 asked for it (2026-11-06): a send's own condition, checked after admission and the session's re-read.
const actionsOf = (f: ReturnType<typeof fixture>) => (f.managed as unknown as { state: { actions: Array<{ sessionId: string }> } }).state.actions.filter(a => a.sessionId === f.s.id);
describe('send onlyIf', () => {
  it('a reason given after admission refuses with CONFLICT, records no action and starts nothing', async () => {
    // the send's admission is OrchestrationStore.admit since 2026-11-12 (send speed: optional maintenance beside the send)
    const f = fixture(), operations = f.ctx.orchestration.store, admit = operations.admit.bind(operations);
    let admittedOnce = false; vi.spyOn(operations, 'admit').mockImplementation(async () => { await admit(); admittedOnce = true; });
    const before = actionsOf(f).length, admitted = vi.fn();
    await expect(f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }, { admitted, onlyIf: () => admittedOnce ? 'The team is not settled.' : undefined })).rejects.toMatchObject({ code: 'CONFLICT', message: 'The team is not settled.' });
    expect(admitted).toHaveBeenCalledTimes(1);
    expect(actionsOf(f)).toHaveLength(before); expect(f.runtime.calls).toHaveLength(0);
    await f.stop();
  });
  it('an absent hook, or one with no reason, leaves the send as it was', async () => {
    for (const onlyIf of [undefined, () => undefined]) {
      const f = fixture(), a = await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'fixture' }, onlyIf ? { onlyIf } : {});
      expect(a.kind).toBe('send'); expect(f.runtime.calls).toHaveLength(1);
      f.runtime.calls[0]!.finish({ state: 'finished' }); f.runtime.calls[0]!.exit();
      await f.stop();
    }
  });
});

describe('job evidence in the custody ledger', () => {
  const recorded = (inspector: ProcessInspector = async () => ({ state: 'gone' })) => {
    const dir = tmpDir(), state = emptyManaged(), s: ManagedSession = { id: 'b'.repeat(32), key: `codex:${'b'.repeat(32)}`, version: 1, provider: 'codex', title: 'fixture', cwd: 'C:\\synthetic\\repository', createdBy: 'user', kind: 'managed', binding: { executor: 'owned-process', writer: 'unknown' }, config: { model: 'fixture', policy: 'workspace', trustRuntime: true }, configVersion: 1, connection: 'disconnected', execution: 'unknown', createdAt: 'fixture', updatedAt: 'fixture', outcome: 'unreviewed' };
    state.sessions.push(s);
    const custody = new RuntimeCustody(dir, state, writeDurable, inspector); custody.reserve(s, 'exact-action', 'exact-generation'); custody.identified(s.id, 'exact-action', identity); custody.submitted(s.id, 'exact-action');
    return { dir, state, s, custody };
  };
  it('a job-empty release is stored with the existing descendants value and survives a restart', () => {
    const f = recorded(); f.custody.outcome(f.s.id, 'exact-action', { state: 'failed', error: 'synthetic' }); f.custody.exited(f.s.id, 'exact-action', false, 'forced', tree(0), true);
    const saved = JSON.parse(fs.readFileSync(f.custody.file, 'utf8')).records[0];
    // Values an older build accepts: no new descendants value, the job evidence only as an extra tree field.
    expect(['not-submitted', 'runtime-cleanup', 'unresolved', 'user-attested']).toContain(saved.descendants);
    expect(saved).toMatchObject({ state: 'released', descendants: 'runtime-cleanup', tree: { job: 'attached', atExit: { live: 0 } } });
    const restarted = new RuntimeCustody(f.dir, f.state); expect(restarted.unavailable).toBeUndefined(); expect(restarted.get(f.s.id)?.state).toBe('released');
  });
  it('a normal finish names what it left running and still releases (a normal finish ends nothing)', () => {
    const f = recorded(); f.custody.outcome(f.s.id, 'exact-action', { state: 'finished' }); f.custody.exited(f.s.id, 'exact-action', true, 'cooperative', tree(1), true);
    const r = f.custody.get(f.s.id)!; expect(r.state).toBe('released'); expect(r.detail).toMatch(/1 program it started was still running and left running/);
  });
  it('custody End of a live job-backed runtime says what ending the job established', async () => {
    const empty = recorded(), r1 = empty.custody.get(empty.s.id)!;
    const ended = await empty.custody.end(empty.s.id, r1.actionId, r1.revision, 'end-job-empty', async () => tree(0));
    expect(ended).toMatchObject({ descendants: 'unresolved', state: 'cleanup-pending' }); expect(ended.detail).toMatch(/none of the programs it started still running.*result isn't known/);
    const left = recorded(), r2 = left.custody.get(left.s.id)!;
    expect((await left.custody.end(left.s.id, r2.actionId, r2.revision, 'end-job-survivor', async () => tree(1))).detail).toMatch(/1 of those programs was still running afterwards/);
  });
  it('an End racing the runtime\'s own job-empty release never turns the released record back', async () => {
    const f = recorded(); f.custody.outcome(f.s.id, 'exact-action', { state: 'interrupted' }); const r = f.custody.get(f.s.id)!;
    const ended = await f.custody.end(f.s.id, r.actionId, r.revision, 'end-races-exit', async () => { f.custody.exited(f.s.id, 'exact-action', false, 'forced', tree(0), true); return tree(0); });
    expect(ended).toMatchObject({ state: 'released', descendants: 'runtime-cleanup', ending: { state: 'completed' } });
    expect(new RuntimeCustody(f.dir, f.state).unavailable).toBeUndefined();
  });
  it('rejects malformed job evidence on read', () => {
    const f = recorded(); f.custody.exited(f.s.id, 'exact-action', false, 'forced', tree(1), true);
    const saved = JSON.parse(fs.readFileSync(f.custody.file, 'utf8')); saved.records[0].tree.atExit.live = -1; fs.writeFileSync(f.custody.file, JSON.stringify(saved));
    expect(new RuntimeCustody(f.dir, f.state).unavailable).toMatch(/tree evidence/);
  });
});
