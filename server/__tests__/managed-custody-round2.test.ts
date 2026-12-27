import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN CUSTODY FIXTURES'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import { RuntimeCustody, type ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { ProcessScope } from '../lib/process-scope.js';
import { HELPER_GRACE_MS, ownedProcess, PROGRAM_CLEANUP_MS, SDK_CLEANUP_GRACE_MS, TRANSPORT_DRAIN_MS } from '../agents/managed/owned-process.js';
import type { JobMember, RuntimeJobs } from '../agents/managed/runtime-job.js';
import { StartedChild } from '../agents/managed/runtime-starter.js';
import { OrchestrationStore, writeDurable } from '../orchestration/store.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { Backend, ManagedSession, OwnedProcessIdentity } from '../../shared/unified.js';
import { emptyManaged } from '../../shared/unified.js';
import { testApp, tmpDir, waitFor } from './helpers.js';

const identity: OwnedProcessIdentity = { pid: 700001, createdAt: '133700000000000001', executable: 'C:\\synthetic\\runtime.exe' };
const session = (provider: Backend = 'codex'): ManagedSession => ({ id: 'a'.repeat(32), key: `${provider}:${'a'.repeat(32)}`, version: 1, provider, title: 'fixture', cwd: 'C:\\synthetic\\repository', createdBy: 'user', kind: 'managed', binding: { executor: 'owned-process', writer: 'unknown' }, config: { model: 'fixture', policy: 'workspace', trustRuntime: true }, configVersion: 1, connection: 'disconnected', execution: 'unknown', createdAt: 'fixture', updatedAt: 'fixture', outcome: 'unreviewed' });
function recordFixture(provider: Backend = 'codex', inspector: ProcessInspector = async () => ({ state: 'gone' })) {
  const dir = tmpDir(), state = emptyManaged(), s = session(provider); state.sessions.push(s);
  const custody = new RuntimeCustody(dir, state, writeDurable, inspector); custody.reserve(s, 'exact-action', 'exact-generation'); custody.identified(s.id, 'exact-action', identity); custody.submitted(s.id, 'exact-action'); custody.native(s.id, 'exact-action', 'exact-native');
  return { dir, state, s, custody };
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('round 2 durable custody authority; no real processes', () => {
  it('rejects a stale released custody record paired with a newer action/generation on both restarts', () => {
    const f = recordFixture(); f.custody.exited(f.s.id, 'exact-action', true);
    f.state.actions.push({ id: 'newer-action', key: 'newer-key', digest: 'fixture', sessionId: f.s.id, kind: 'send', delivery: 'unknown', generation: 'newer-generation', createdAt: 'fixture', updatedAt: 'fixture' });
    for (let boot = 0; boot < 2; boot++) { const restored = new RuntimeCustody(f.dir, f.state); expect(restored.unavailable).toMatch(/do not match/); expect(() => restored.assertWriter(f.s.cwd)).toThrow(); }
  });
  it('coalesces same-key End, rejects competing End and attestation, then resumes a recorded crash intent safely', async () => {
    const f = recordFixture(); const r = f.custody.get(f.s.id)!; let finish!: () => void;
    const end = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const first = f.custody.end(f.s.id, r.actionId, r.revision, 'concurrent-ending', end);
    const second = f.custody.end(f.s.id, r.actionId, r.revision, 'concurrent-ending', end);
    await expect(f.custody.end(f.s.id, r.actionId, r.revision, 'competing-ending', end)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(() => f.custody.attest(f.s.id, r.actionId, r.revision, 'Verified fixture writers.', true)).toThrow(/finished stopping/);
    finish(); await Promise.all([first, second]); expect(end).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(fs.readFileSync(f.custody.file, 'utf8')); saved.records[0].ending.state = 'requested'; fs.writeFileSync(f.custody.file, JSON.stringify(saved));
    const inspect = vi.fn(async () => ({ state: 'gone' as const })), restored = new RuntimeCustody(f.dir, f.state, writeDurable, inspect);
    await restored.end(f.s.id, r.actionId, 1, 'concurrent-ending'); expect(inspect).toHaveBeenCalledTimes(1); expect(inspect.mock.calls[0]).toEqual([identity.pid, expect.objectContaining(identity), true]);
    expect(restored.get(f.s.id)?.ending?.state).toBe('completed'); expect(restored.get(f.s.id)?.descendants).toBe('unresolved');
  });
  it('keeps a submitted hosted turn unconfirmed when ending returns no process identity or job evidence', async () => {
    const f = recordFixture('opencode');
    const saved = JSON.parse(fs.readFileSync(f.custody.file, 'utf8'));
    saved.records[0].processes = [];
    fs.writeFileSync(f.custody.file, JSON.stringify(saved));
    const restored = new RuntimeCustody(f.dir, f.state);
    const r = restored.get(f.s.id)!;
    const end = vi.fn(async () => undefined);
    const result = await restored.end(f.s.id, r.actionId, r.revision, 'hosted-end', end);
    expect(end).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ending: { state: 'unconfirmed' }, state: 'cleanup-pending', descendants: 'unresolved' });
    expect(result.detail).toContain('stays locked');
    expect(new RuntimeCustody(f.dir, f.state).get(f.s.id)?.ending?.state).toBe('unconfirmed');
  });
  it('explicit unresolved Quit records exact scope, boot and generation, distinct from a delivery verdict', () => {
    const f = recordFixture(); f.custody.persistUnresolvedForQuit('synthetic-boot'); const record = new RuntimeCustody(f.dir, f.state).get(f.s.id)!;
    expect(record.detachedAtQuit).toMatchObject({ boot: 'synthetic-boot', generation: record.generation, actionId: record.actionId, scope: record.cwd, source: 'user' }); expect(record.turn).toBeUndefined(); expect(record.state).not.toBe('released');
  });
  it.each(['claude', 'codex'] as const)('%s: two restarts preserve writer fence, exact identity and separate user attestation', async provider => {
    const f = recordFixture(provider);
    for (let boot = 0; boot < 2; boot++) {
      const restored = new RuntimeCustody(f.dir, f.state, writeDurable, async () => ({ state: 'gone' }));
      expect(() => restored.assertWriter(f.s.cwd)).toThrow(/Unfinished programs/); expect(restored.get(f.s.id)).toMatchObject({ actionId: 'exact-action', nativeId: 'exact-native', generation: 'exact-generation', processes: [identity] });
      const observed = await restored.inspect(f.s.id, 'exact-action', restored.get(f.s.id)!.revision);
      expect(observed.processes[0]?.observed).toBe('gone'); expect(() => restored.assertWriter(f.s.cwd)).toThrow(/Unfinished programs/);
      expect(() => restored.attest(f.s.id, 'exact-action', observed.revision, 'I inspected the synthetic scope and its descendants.', false)).toThrow(/explicit/);
      if (boot === 1) { const attested = restored.attest(f.s.id, 'exact-action', observed.revision, 'I inspected the synthetic scope and its descendants.', true); expect(attested.attestation?.source).toBe('user'); expect(() => restored.assertWriter(f.s.cwd)).not.toThrow(); }
    }
    expect(new RuntimeCustody(f.dir, f.state).get(f.s.id)?.state).toBe('attested');
  });
  it.each(['gone', 'reused', 'same', 'inaccessible', 'survivor', 'no job', 'unknown', 'missing identity', 'stale'] as const)(
    'Check again after Quit requires a finished turn and an empty attached job (%s)', async evidence => {
      const f = recordFixture();
      const id = f.s.id, action = 'exact-action';
      f.custody.outcome(id, action, { state: evidence === 'unknown' ? 'unknown' : 'finished' });
      const attached = evidence !== 'no job' && evidence !== 'missing identity';
      f.custody.cleanupPending(id, action, 'Quit raced the final event', attached
        ? { job: 'attached', atExit: { live: evidence === 'survivor' ? 1 : 0, at: new Date().toISOString() } }
        : undefined);
      f.custody.persistUnresolvedForQuit('earlier-boot');
      if (evidence === 'missing identity') {
        const saved = JSON.parse(fs.readFileSync(f.custody.file, 'utf8'));
        saved.records[0].processes = [];
        fs.writeFileSync(f.custody.file, JSON.stringify(saved));
      }
      const restored = new RuntimeCustody(f.dir, f.state, writeDurable, async (pid, process, end) => {
        expect(pid).toBe(identity.pid); expect(process).toMatchObject(identity); expect(end).toBe(false);
        if (evidence === 'stale') restored.cleanupPending(id, action, 'Newer inspection');
        return { state: evidence === 'same' || evidence === 'inaccessible' || evidence === 'reused' ? evidence : 'gone' };
      });
      const check = restored.inspect(id, action, restored.get(id)!.revision);
      if (evidence === 'stale') await expect(check).rejects.toMatchObject({ code: 'STALE' });
      else await check;
      const restarted = new RuntimeCustody(f.dir, f.state);
      if (evidence === 'gone' || evidence === 'reused') {
        expect(restarted.get(id)).toMatchObject({ state: 'released', descendants: 'runtime-cleanup', turn: { state: 'finished' }, processes: [{ observed: evidence }] });
        expect(restarted.get(id)?.detail).toContain('none of the programs it started still running');
        expect(() => restarted.assertWriter(f.s.cwd)).not.toThrow();
      } else {
        expect(restarted.get(id)?.state).toBe('cleanup-pending');
        expect(() => restarted.assertWriter(f.s.cwd)).toThrow(/Unfinished programs/);
      }
    });
  it('the spawn-to-identity crash window stays held and refuses automatic termination', async () => {
    const dir = tmpDir(), s = session(), state = emptyManaged(); state.sessions.push(s); const custody = new RuntimeCustody(dir, state); custody.reserve(s, 'spawn-window', 'g');
    const restart = new RuntimeCustody(dir, state); const r = restart.get(s.id)!;
    await expect(restart.end(s.id, r.actionId, r.revision, 'ending-key')).rejects.toThrow(/No exact/); expect(() => restart.assertWriter(s.cwd)).toThrow();
    const inspected = await restart.inspect(s.id, r.actionId, r.revision); restart.attest(s.id, r.actionId, inspected.revision, 'Inspected synthetic runtime and descendants independently.', true);
    expect(() => restart.assertWriter(s.cwd)).not.toThrow();
  });
  it.each(['reused', 'gone', 'inaccessible'] as const)('%s identity never authorizes a substituted process kill', async state => {
    const terminate = vi.fn(); const inspector: ProcessInspector = async (_pid, expected, ending) => {
      expect(expected).toMatchObject(identity);
      // Injected held-handle implementation refuses before its termination operation for these outcomes.
      if (state === ('same' as string) && ending) terminate();
      return { state };
    };
    const f = recordFixture('codex', inspector), r = f.custody.get(f.s.id)!;
    await f.custody.end(f.s.id, r.actionId, r.revision, 'one-explicit-ending'); expect(terminate).not.toHaveBeenCalled(); expect(() => f.custody.assertWriter(f.s.cwd)).toThrow();
  });
  it('explicit live owned handle ending is single-invocation and stale recovery is rejected', async () => {
    const f = recordFixture(), r = f.custody.get(f.s.id)!, revision = r.revision, end = vi.fn(async () => undefined);
    await f.custody.end(f.s.id, r.actionId, revision, 'one-exact-key', end);
    await f.custody.end(f.s.id, r.actionId, revision, 'one-exact-key', end); expect(end).toHaveBeenCalledTimes(1);
    await expect(f.custody.end(f.s.id, r.actionId, revision, 'another-key', end)).rejects.toMatchObject({ code: 'STALE' });
    expect(r.descendants).toBe('unresolved'); expect(r.state).toBe('cleanup-pending');
  });
  it('an owned ChildProcess handle is invoked once and never after its close event', async () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), kill: vi.fn(() => { queueMicrotask(() => child.emit('close', 0)); return true; }) });
    const owned = ownedProcess(child as any); await Promise.all([owned.end(), owned.end()]); await owned.end(); expect(child.kill).toHaveBeenCalledTimes(1); expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    const alreadyExited = Object.assign(new EventEmitter(), { stdin: new PassThrough(), kill: vi.fn() }); const second = ownedProcess(alreadyExited as any); alreadyExited.emit('close', 0); await second.end(); expect(alreadyExited.kill).not.toHaveBeenCalled();
  });
  it('a forced end whose exit was not confirmed is not kept: the next end asks again, and none is asked after the exit (2026-11-20, R4)', async () => {
    vi.useFakeTimers();
    const kill = vi.fn(() => true), child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), kill }), owned = ownedProcess(child as any);
    const first = owned.end().catch(e => e as Error);
    await vi.advanceTimersByTimeAsync(TRANSPORT_DRAIN_MS + 1);
    expect((await first)?.message).toMatch(/exit is still unconfirmed/);
    expect(kill).toHaveBeenCalledTimes(1);
    // a later Stop, forced end or Quit acts again rather than being given the first one's rejection
    const second = owned.end().catch(e => e as Error);
    await vi.advanceTimersByTimeAsync(0);
    expect(kill).toHaveBeenCalledTimes(2);
    child.emit('close', null, 'SIGTERM');
    expect(await second).toBeUndefined();
    await owned.end(); expect(kill).toHaveBeenCalledTimes(2);
  });
  describe.runIf(process.platform === 'win32')('read-only Codex discovery at shutdown', () => {
    const start = async (managed = false) => {
      vi.useFakeTimers();
      const kill = vi.fn(() => true), child = Object.assign(new EventEmitter(), { pid: identity.pid, stdin: new PassThrough(), kill });
      const key = randomUUID();
      const jobs = {
        own: async () => identity, members: async () => ({ attached: true, members: [] }),
        isAttached: vi.fn(() => true), force: vi.fn(), detach: vi.fn(), end: vi.fn(),
        endJob: vi.fn(async () => ({ result: 'ended', remaining: 0 } as { result: 'ended' | 'refused'; remaining?: number })),
      };
      const scope = new ProcessScope();
      const owned = scope.run(() => ownedProcess(child as unknown as ChildProcess, undefined, managed ? 'action' : undefined,
        { jobs, key, executable: identity.executable, discoveryOnly: true }));
      await owned.own();
      return { scope, owned, child, jobs, key, kill };
    };

    it('lets a responsive reader leave on EOF and does not end its job', async () => {
      const { child, scope, jobs, owned, kill } = await start();
      const stopped = scope.stop();
      expect(child.stdin.writableEnded).toBe(true);
      child.emit('close', 0, null); await stopped; await owned.exited;
      expect(jobs.endJob).not.toHaveBeenCalled();
      expect(kill).not.toHaveBeenCalled();
    });

    it('ends only the attached reader after its grace, once, and still waits for the child to close', async () => {
      const { child, scope, jobs, owned, key, kill } = await start();
      let done = false;
      const stopped = scope.stop().then(() => { done = true; });
      const closed = owned.close();
      await vi.advanceTimersByTimeAsync(HELPER_GRACE_MS - 1);
      expect(jobs.endJob).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      expect(jobs.endJob.mock.calls).toEqual([[key, { adopt: false }]]);
      expect(done).toBe(false);
      child.emit('close', null, 'SIGTERM');
      await Promise.all([stopped, closed]);
      expect(done).toBe(true);
      expect(jobs.endJob).toHaveBeenCalledTimes(1);
      expect(kill).not.toHaveBeenCalled();
    });

    it.each(['refused', 'lost attachment', 'managed action', 'unconfirmed count', 'surviving member', 'changed PID'])('never falls back to a PID or widens a reader end on %s', async reason => {
      const { child, jobs, owned, kill } = await start(reason === 'managed action');
      jobs.endJob.mockResolvedValue(reason === 'unconfirmed count' ? { result: 'ended' }
        : reason === 'surviving member' ? { result: 'ended', remaining: 1 } : { result: 'refused' });
      const closed = owned.close().catch(error => error as Error);
      if (reason === 'changed PID') child.pid++;
      if (reason === 'lost attachment') jobs.isAttached.mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(SDK_CLEANUP_GRACE_MS + TRANSPORT_DRAIN_MS + 500);
      expect(await closed).toBeInstanceOf(Error);
      expect(jobs.endJob).toHaveBeenCalledTimes(['refused', 'unconfirmed count', 'surviving member'].includes(reason) ? 1 : 0);
      expect(kill).not.toHaveBeenCalled();
      expect(owned.isClosed()).toBe(false);
      child.emit('close', 0, null); await owned.exited;
    });
  });
  it.runIf(process.platform === 'win32')('OpenCode retains a failed required job end for one shared retry and never falls back to its root PID', async () => {
    const kill = vi.fn(() => true), child = Object.assign(new EventEmitter(), { pid: 700002, stdin: new PassThrough(), kill });
    let attached = true, calls = 0;
    const jobs = {
      own: async () => identity,
      members: async () => ({ attached, members: [] }),
      end: async () => 'detached' as const,
      detach: vi.fn(),
      isAttached: () => attached,
      force: vi.fn(),
      endJob: vi.fn(async () => {
        calls++;
        if (calls === 1) return { result: 'refused' as const };
        attached = false;
        queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
        return { result: 'ended' as const };
      }),
    };
    const owned = ownedProcess(child as any, 100, undefined, { jobs: jobs as any, key: 'opencode-retry-key', executable: identity.executable, endProgramAfterRootExit: true });
    await owned.own();
    await expect(owned.end()).rejects.toThrow(/required OpenCode runtime job could not be ended/);
    expect(kill).not.toHaveBeenCalled();
    await Promise.all([owned.end(), owned.end()]);
    expect(jobs.endJob).toHaveBeenCalledTimes(2);
    expect(kill).not.toHaveBeenCalled();
    expect(owned.tree()).toMatchObject({ job: 'unavailable', endedJob: true });
  });
  it.runIf(process.platform === 'win32').each([0, 1, undefined])('requires a positive empty job receipt after detachment (remaining %s)', async remaining => {
    const child = Object.assign(new EventEmitter(), { pid: 700002, stdin: new PassThrough(), kill: vi.fn() });
    let attached = true;
    const jobs = {
      own: async () => identity, members: async () => ({ attached, members: [] }), isAttached: () => attached,
      end: async () => 'detached' as const, detach: vi.fn(), force: vi.fn(),
      endJob: async () => {
        attached = false;
        queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
        return { result: 'ended' as const, remaining };
      },
    };
    const owned = ownedProcess(child as any, 100, undefined, { jobs: jobs as any, key: 'owned-resources', executable: identity.executable, endProgramAfterRootExit: true });
    await owned.own();
    expect(owned.confirmedJobEnd()).toBe(false);
    await owned.end();
    await owned.exited;
    expect(owned.confirmedJobEnd()).toBe(remaining === 0);
    expect(child.kill).not.toHaveBeenCalled();
  });
  it('OpenCode retains a broker-born job when its wrapper closes before exact identity is recorded', async () => {
    const child = Object.assign(new EventEmitter(), { pid: identity.pid, stdin: new PassThrough(), kill: vi.fn(() => true), identity }) as any;
    Object.setPrototypeOf(child, StartedChild.prototype);
    let attached = true;
    const jobs = {
      own: vi.fn(),
      members: async () => ({ attached, members: [] }),
      end: async () => 'detached' as const,
      detach: vi.fn(),
      isAttached: () => attached,
      endJob: vi.fn(async () => { attached = false; return { result: 'ended' as const }; }),
    };
    const owned = ownedProcess(child, 100, undefined, { jobs: jobs as any, key: 'opencode-early-key', executable: identity.executable, endProgramAfterRootExit: true });
    child.emit('close', 0, null);
    await owned.exited;
    expect(jobs.own).not.toHaveBeenCalled();
    expect(jobs.endJob).not.toHaveBeenCalled();
    expect(jobs.detach).not.toHaveBeenCalled();
    expect(owned.tree()).toMatchObject({ job: 'attached' });
  });
  it('OpenCode retains its broker job when program cleanup or final verification races a broker failure', async () => {
    const child = Object.assign(new EventEmitter(), { pid: identity.pid, stdin: new PassThrough(), kill: vi.fn(() => true), identity }) as any;
    let attached = true;
    const jobs = {
      own: vi.fn(async () => identity),
      members: vi.fn(async () => { throw Error('broker restarted during final verification'); }),
      end: vi.fn(async () => 'gone' as const),
      detach: vi.fn(), isAttached: () => attached,
    };
    const owned = ownedProcess(child, 100, undefined, { jobs: jobs as any, key: 'opencode-broker-race', executable: identity.executable, endProgramAfterRootExit: true, normalProgramCleanup: () => true });
    await owned.own(); child.emit('close', 0, null); await owned.exited;
    expect(jobs.members).toHaveBeenCalled(); expect(jobs.detach).not.toHaveBeenCalled(); expect(jobs.end).not.toHaveBeenCalled();
    expect(owned.tree()).toMatchObject({ job: 'attached' });
    attached = false; expect(owned.tree()).toMatchObject({ job: 'unavailable' });
  });
  describe('selective cleanup after an orderly OpenCode exit', () => {
    const key = 'exact-generation:2';
    const server: JobMember = { ...identity, pid: identity.pid + 1, createdAt: '133700000000000002', role: 'other', state: 'running' };
    const secondServer: JobMember = { ...server, pid: identity.pid + 6, createdAt: '133700000000000007' };
    const dev: JobMember = { ...server, pid: server.pid + 1, createdAt: '133700000000000003', executable: 'C:\\project\\conhost.exe' };
    const consoleHost: JobMember = { ...server, pid: dev.pid + 1, createdAt: '133700000000000004', executable: path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'conhost.exe').toUpperCase() };
    const inaccessible: JobMember = { ...consoleHost, pid: consoleHost.pid + 1, createdAt: '0', executable: undefined, state: 'inaccessible' };
    const missingImage: JobMember = { ...server, executable: undefined };
    const snapshot = (...members: JobMember[]) => ({ attached: true, members });
    const memberIdentity = ({ pid, createdAt, executable }: JobMember) => ({ pid, createdAt, executable });
    const after = <T>(ms: number, value: T) => new Promise<T>(resolve => setTimeout(() => resolve(value), ms));

    function fixture() {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const child = Object.assign(new EventEmitter(), { pid: identity.pid, stdin: new PassThrough(), kill: vi.fn() });
      let attached = true, forced = false;
      const jobs = {
        own: vi.fn(async () => identity),
        members: vi.fn<RuntimeJobs['members']>().mockResolvedValue(snapshot()),
        end: vi.fn<RuntimeJobs['end']>().mockResolvedValue('gone'),
        detach: vi.fn(() => { attached = false; }),
        isAttached: () => attached,
        holdAfterExit: vi.fn<RuntimeJobs['holdAfterExit']>(),
        adoptMembers: vi.fn<RuntimeJobs['adoptMembers']>().mockResolvedValue({ adopted: 0, missed: 0 }),
        force: vi.fn(() => { forced = true; }),
        isForced: () => forced,
        endJob: vi.fn<RuntimeJobs['endJob']>().mockImplementation(async () => { attached = false; return { result: 'ended' }; }),
      };
      const owned = ownedProcess(child as unknown as ChildProcess, undefined, undefined, { jobs, key, executable: identity.executable, endProgramAfterRootExit: true, normalProgramCleanup: () => true });
      const exit = async () => { await owned.own(); child.emit('close', 0, null); await vi.advanceTimersByTimeAsync(0); };
      return { child, jobs, owned, exit };
    }

    async function expectRetained({ child, jobs, owned }: ReturnType<typeof fixture>) {
      await expect(owned.close()).resolves.toBeUndefined();
      const cause = owned.cleanupCause(), tree = owned.tree();
      expect(cause).toBe('unknown');
      expect(tree).toMatchObject({ job: 'attached' });
      expect(tree?.atExit?.live).not.toBe(0);
      expect(jobs.holdAfterExit).not.toHaveBeenCalled();
      expect(jobs.detach).not.toHaveBeenCalled();
      expect(jobs.endJob).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
      const f = recordFixture('opencode');
      f.custody.exited(f.s.id, 'exact-action', cause === 'cooperative' || cause === 'helper-cleanup', cause, tree, true);
      expect(f.custody.get(f.s.id)).toMatchObject({ state: 'cleanup-pending', descendants: 'unresolved', cleanupCause: 'unknown', generation: 'exact-generation' });
      expect(() => f.custody.assertWriter(f.s.cwd)).toThrow(/Unfinished programs/);
    }

    it.each(['adoption', 'first read'] as const)('expires while %s is unanswered and ignores its late reply', async phase => {
      const f = fixture(), { jobs, owned, exit } = f;
      let reply!: () => void;
      if (phase === 'adoption') jobs.adoptMembers.mockImplementationOnce(() => new Promise(resolve => { reply = () => resolve({ adopted: 1, missed: 0 }); }));
      else jobs.members.mockImplementationOnce(() => new Promise(resolve => { reply = () => resolve(snapshot()); }));

      await exit();
      const finished = vi.fn(); void owned.exited.then(finished);
      await vi.advanceTimersByTimeAsync(PROGRAM_CLEANUP_MS - 1);
      expect(finished).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(finished).toHaveBeenCalledTimes(1);
      await expectRetained(f);
      const tree = owned.tree();

      reply();
      await vi.advanceTimersByTimeAsync(PROGRAM_CLEANUP_MS);
      expect(jobs.adoptMembers).toHaveBeenCalledExactlyOnceWith(key);
      expect(jobs.members.mock.calls).toEqual(phase === 'adoption' ? [] : [[key]]);
      expect(jobs.end).not.toHaveBeenCalled();
      expect(owned.tree()).toEqual(tree);
      await expectRetained(f);
    });

    it('discards an empty first read at the monotonic deadline even before the timeout callback runs', async () => {
      const f = fixture(), { jobs, exit } = f;
      let reply!: (value: ReturnType<typeof snapshot>) => void;
      jobs.members.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
      await exit();

      vi.spyOn(performance, 'now').mockReturnValue(performance.now() + PROGRAM_CLEANUP_MS);
      reply(snapshot());
      await expectRetained(f);
      expect(jobs.members).toHaveBeenCalledExactlyOnceWith(key);
      expect(jobs.end).not.toHaveBeenCalled();
    });

    it('ignores a late successful end and never submits the second member or rereads the job', async () => {
      const f = fixture(), { jobs, owned, exit } = f;
      jobs.members.mockResolvedValueOnce(snapshot(server, secondServer));
      jobs.end.mockImplementationOnce(() => after(PROGRAM_CLEANUP_MS + 1, 'gone'));
      await exit();

      const finished = vi.fn(); void owned.exited.then(finished);
      await vi.advanceTimersByTimeAsync(PROGRAM_CLEANUP_MS);
      expect(finished).toHaveBeenCalledTimes(1);
      await expectRetained(f);
      const tree = owned.tree();
      expect(tree?.atExit?.live).toBe(2);

      await vi.advanceTimersByTimeAsync(1);
      expect(jobs.members).toHaveBeenCalledExactlyOnceWith(key);
      expect(jobs.end).toHaveBeenCalledExactlyOnceWith(key, memberIdentity(server), false);
      expect(owned.tree()).toEqual(tree);
      await expectRetained(f);
    });

    it('charges adoption, multiple passes and a transient reread to one deadline', async () => {
      const f = fixture(), { jobs, owned, exit } = f;
      jobs.adoptMembers.mockImplementationOnce(() => after(4_000, { adopted: 1, missed: 0 }));
      jobs.members.mockImplementationOnce(() => after(3_000, snapshot(server)))
        .mockImplementationOnce(() => after(3_500, snapshot(missingImage)))
        .mockImplementationOnce(() => after(400, snapshot(secondServer)));
      jobs.end.mockImplementationOnce(() => after(4_000, 'gone'));
      await exit();

      const finished = vi.fn(); void owned.exited.then(finished);
      await vi.advanceTimersByTimeAsync(PROGRAM_CLEANUP_MS - 1);
      expect(finished).not.toHaveBeenCalled();
      expect(jobs.members.mock.calls).toEqual([[key], [key], [key]]);
      await vi.advanceTimersByTimeAsync(1);
      expect(finished).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(600);
      expect(jobs.members.mock.calls).toEqual([[key], [key], [key]]);
      expect(jobs.end).toHaveBeenCalledExactlyOnceWith(key, memberIdentity(server), false);
      await expectRetained(f);
    });

    it('finishes cleanup of two slow helpers within the budget and keeps the dev process', async () => {
      const { jobs, owned, exit } = fixture();
      jobs.adoptMembers.mockImplementationOnce(() => after(1_000, { adopted: 1, missed: 0 }));
      jobs.members.mockImplementationOnce(() => after(1_000, snapshot(server, secondServer, dev)))
        .mockImplementationOnce(() => after(1_000, snapshot(dev)));
      jobs.end.mockImplementation(() => after(4_900, 'gone'));
      await exit();

      await vi.advanceTimersByTimeAsync(12_800);
      await expect(owned.close()).resolves.toBeUndefined();
      expect(owned.cleanupCause()).toBe('cooperative');
      expect(jobs.end.mock.calls).toEqual([[key, memberIdentity(server), false], [key, memberIdentity(secondServer), false]]);
      expect(jobs.members.mock.calls).toEqual([[key], [key]]);
      expect(jobs.holdAfterExit).toHaveBeenCalledExactlyOnceWith(key, 'exact-generation', { atExit: expect.objectContaining({ live: 1 }) });
      expect(jobs.detach).not.toHaveBeenCalled();
      expect(jobs.endJob).not.toHaveBeenCalled();
    });

    it.runIf(process.platform === 'win32')('lets an explicit whole-job end supersede a pending selective end', async () => {
      const { child, jobs, owned, exit } = fixture();
      jobs.members.mockResolvedValueOnce(snapshot(server, secondServer)).mockResolvedValue({ attached: false, members: [] });
      jobs.end.mockImplementationOnce(() => after(PROGRAM_CLEANUP_MS + 1, 'gone'));
      await exit();

      const ended = owned.end();
      await vi.advanceTimersByTimeAsync(TRANSPORT_DRAIN_MS);
      await expect(ended).resolves.toBeUndefined();
      expect(owned.cleanupCause()).toBe('forced');
      expect(owned.tree()).toMatchObject({ job: 'unavailable', endedJob: true });
      await vi.advanceTimersByTimeAsync(PROGRAM_CLEANUP_MS);
      expect(jobs.endJob).toHaveBeenCalledExactlyOnceWith(key, { adopt: true });
      expect(jobs.end).toHaveBeenCalledExactlyOnceWith(key, memberIdentity(server), false);
      expect(jobs.members.mock.calls).toEqual([[key], [key]]); // Initial selective read and forced exit evidence.
      expect(jobs.detach).toHaveBeenCalledExactlyOnceWith(key);
      expect(jobs.holdAfterExit).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
    });

    it('ends the exact private server, skips the system console host, and holds the dev process after a transient unreadable member disappears', async () => {
      const { child, jobs, owned, exit } = fixture();
      const root = { ...identity, role: 'runtime', state: 'running' } as const;
      const sameName = { ...dev, pid: inaccessible.pid + 1, createdAt: '133700000000000006', executable: 'C:\\project\\runtime.exe' };
      jobs.members.mockResolvedValueOnce(snapshot(root, server, dev, sameName, consoleHost)).mockResolvedValueOnce(snapshot(dev, sameName, inaccessible)).mockResolvedValue(snapshot(dev, sameName, consoleHost));
      await exit();
      expect(jobs.holdAfterExit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      await owned.exited;
      expect(jobs.end).toHaveBeenCalledExactlyOnceWith(key, memberIdentity(server), false);
      expect(jobs.members.mock.calls).toEqual([[key], [key], [key]]);
      expect(jobs.holdAfterExit).toHaveBeenCalledExactlyOnceWith(key, 'exact-generation', { atExit: expect.objectContaining({ live: 2, survivors: [expect.objectContaining(memberIdentity(dev)), expect.objectContaining(memberIdentity(sameName))] }) });
      expect(jobs.detach).not.toHaveBeenCalled();
      expect(jobs.endJob).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
      expect(owned.cleanupCause()).toBe('cooperative');
    });

    it('waits for a missing image before sending exact member proof to the broker', async () => {
      const { jobs, owned, exit } = fixture();
      jobs.members.mockResolvedValueOnce(snapshot(missingImage)).mockResolvedValueOnce(snapshot(server));
      await exit();
      expect(jobs.end).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      await owned.exited;
      expect(jobs.end).toHaveBeenCalledExactlyOnceWith(key, memberIdentity(server), false);
      expect(jobs.detach).toHaveBeenCalledExactlyOnceWith(key);
      expect(owned.tree()?.atExit?.live).toBe(0);
    });

    it.each(['not-member', 'reused', 'inaccessible'] as const)('rereads the same job after a raced end reports %s', async result => {
      const { child, jobs, owned, exit } = fixture();
      jobs.members.mockResolvedValueOnce(snapshot(server, dev)).mockResolvedValue(snapshot(dev));
      jobs.end.mockResolvedValueOnce(result);
      await exit();
      expect(jobs.holdAfterExit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      await owned.exited;
      expect(jobs.end).toHaveBeenCalledExactlyOnceWith(key, memberIdentity(server), false);
      expect(jobs.holdAfterExit).toHaveBeenCalledExactlyOnceWith(key, 'exact-generation', { atExit: expect.objectContaining({ live: 1 }) });
      expect(jobs.endJob).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
    });

    it.each([['inaccessible', inaccessible], ['missing image', missingImage]] as const)('keeps the writer fenced when a member remains %s at the deadline', async (_label, member) => {
      const { child, jobs, owned, exit } = fixture();
      jobs.members.mockResolvedValue(snapshot(member, dev, consoleHost));
      await exit();
      const finished = vi.fn(); void owned.exited.then(finished);
      await vi.advanceTimersByTimeAsync(999);
      expect(finished).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await owned.exited;
      expect(jobs.members).toHaveBeenCalledTimes(5);
      expect(jobs.end).not.toHaveBeenCalled();
      expect(jobs.holdAfterExit).not.toHaveBeenCalled();
      expect(jobs.detach).not.toHaveBeenCalled();
      expect(jobs.endJob).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
      const cause = owned.cleanupCause(), tree = owned.tree();
      expect(cause).toBe('unknown');
      expect(tree).toMatchObject({ job: 'attached', atExit: { live: 2, survivors: expect.arrayContaining([expect.objectContaining({ pid: member.pid, createdAt: member.createdAt })]) } });
      const f = recordFixture('opencode');
      f.custody.exited(f.s.id, 'exact-action', cause === 'cooperative' || cause === 'helper-cleanup', cause, tree, true);
      expect(f.custody.get(f.s.id)).toMatchObject({ state: 'cleanup-pending', descendants: 'unresolved' });
      expect(() => f.custody.assertWriter(f.s.cwd)).toThrow(/Unfinished programs/);
    });

    it('keeps custody if the retry exceeds the deadline and ignores its late identity', async () => {
      const { jobs, owned, exit } = fixture();
      let reply!: (value: ReturnType<typeof snapshot>) => void;
      jobs.members.mockResolvedValueOnce(snapshot(missingImage)).mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
      await exit();
      await vi.advanceTimersByTimeAsync(1000);
      await owned.exited;
      expect(jobs.members).toHaveBeenCalledTimes(2);
      reply(snapshot(server));
      await vi.advanceTimersByTimeAsync(0);
      expect(jobs.end).not.toHaveBeenCalled();
      expect(jobs.holdAfterExit).not.toHaveBeenCalled();
      expect(jobs.detach).not.toHaveBeenCalled();
      expect(owned.cleanupCause()).toBe('unknown');
      expect(owned.tree()).toMatchObject({ job: 'attached', atExit: { live: 1 } });
    });

    it('switches to a whole-job end when the generation is forced during the selective retry', async () => {
      const { child, jobs, owned, exit } = fixture();
      jobs.members.mockResolvedValueOnce(snapshot(inaccessible, dev, server)).mockResolvedValue({ attached: false, members: [] });
      await exit();
      jobs.force();
      await vi.advanceTimersByTimeAsync(200);
      await owned.exited;
      expect(jobs.endJob).toHaveBeenCalledExactlyOnceWith(key, { adopt: true });
      expect(jobs.end).not.toHaveBeenCalled();
      expect(jobs.holdAfterExit).not.toHaveBeenCalled();
      expect(jobs.detach).toHaveBeenCalledExactlyOnceWith(key);
      expect(child.kill).not.toHaveBeenCalled();
      expect(owned.tree()).toMatchObject({ job: 'unavailable', endedJob: true });
    });
  });
  it('cleanup accounts for SDK grace and late drain without losing known result or caching a failed retry', async () => {
    vi.useFakeTimers(); const child = Object.assign(new EventEmitter(), { stdin: new PassThrough() }), owned = ownedProcess(child as any);
    let finished = false; const pending = owned.close().then(() => { finished = true; }).catch(e => e);
    await vi.advanceTimersByTimeAsync(SDK_CLEANUP_GRACE_MS); expect(finished).toBe(false);
    child.emit('close', 0); await pending; expect(finished).toBe(true); await owned.close();
    const lateChild = Object.assign(new EventEmitter(), { stdin: new PassThrough() }), late = ownedProcess(lateChild as any), failed = late.close().catch(e => e);
    await vi.advanceTimersByTimeAsync(SDK_CLEANUP_GRACE_MS + TRANSPORT_DRAIN_MS + 1); expect((await failed).message).toMatch(/unconfirmed/); lateChild.emit('close', 0); await expect(late.close()).resolves.toBeUndefined();
  });
  it('Quit persistence failure retains custody and never claims a saved departure; late callbacks cannot write after detach', () => {
    const f = recordFixture(), writes = vi.fn(writeDurable), ledger = new RuntimeCustody(f.dir, f.state, writes); writes.mockImplementationOnce(() => { throw Error('synthetic disk full'); });
    expect(() => ledger.persistUnresolvedForQuit()).toThrow('synthetic disk full'); expect(ledger.unavailable).toMatch(/persistence failed/);
    expect(ledger.persistUnresolvedForQuit()).toHaveLength(1); ledger.detachAuthority(); const count = writes.mock.calls.length;
    expect(() => ledger.exited(f.s.id, 'exact-action', false)).toThrow(/released.*authority/); expect(writes).toHaveBeenCalledTimes(count);
  });
});

class MemoryRuntime implements RuntimeAdapter {
  id = 'round2-memory'; blocked = false; endCalls = 0;
  calls: Array<{ spec: RuntimeSpec; sink: RuntimeSink; finish: (r: Awaited<RuntimeHandle['done']>) => void; exit: () => void }> = [];
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; }); this.calls.push({ spec, sink, finish, exit });
    return { generation: spec.generation!, done, exited, cleanupCause: () => this.endCalls ? 'forced' : this.blocked ? 'timed-out' : 'cooperative', close: async () => { if (this.blocked) throw Error('injected unresponsive transport'); finish({ state: 'unknown' }); exit(); }, interrupt: async () => { finish({ state: 'interrupted' }); return 'fixture'; }, endOwned: async () => { this.endCalls++; finish({ state: 'unknown' }); exit(); } };
  }
  // as every real adapter does: submitted after beforeSubmit, where the checks that guard input are joined
  async begin() { const c = this.calls.at(-1)!; c.sink.process?.(identity); await c.sink.beforeSubmit?.(); c.sink.stage?.('submission-begun'); c.sink.identified?.(`native-${c.spec.osId}`); c.sink.acknowledged(`turn-${c.spec.actionId}`); }
}
function serviceFixture(provider: Backend) {
  const h = testApp(), runtime = new MemoryRuntime(); h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd); h.ctx.store.state.projects.push({ id: 'fixture-project', name: 'Fixture', rootPath: cwd, archived: false } as any);
  const deps = { config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: runtime, codex: runtime }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector };
  const managed = new ManagedSessions(deps); h.ctx.agents.managed = managed;
  const s = managed.create({ provider, projectId: 'fixture-project', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
  return { ...h, runtime, deps, managed, s };
}
describe('round 2 custody integrated with exact managed sessions', () => {
  it.each(['claude', 'codex'] as const)('%s: a custody outcome write fault never hides a known turn, and late exit retries persistence', async provider => {
    const h = serviceFixture(provider), a = await h.managed.send(h.s.id, { idempotencyKey: 'known-result-custody-fault', text: 'fixture' }); await h.runtime.begin(); h.runtime.blocked = true;
    vi.spyOn(h.managed.custody, 'outcome').mockImplementationOnce(() => { throw Error('synthetic custody write failure'); }); h.runtime.calls[0]!.finish({ state: 'finished' });
    await waitFor(() => a.terminalResult?.state === 'finished'); expect(h.s.execution).toBe('finished'); expect(a.delivery).toBe('acknowledged'); h.runtime.calls[0]!.exit(); await waitFor(() => h.managed.custody.get(h.s.id)?.cleanupCause === 'timed-out'); expect(h.managed.custody.get(h.s.id)?.turn?.state).toBe('finished'); expect(h.managed.custody.get(h.s.id)?.state).toBe('cleanup-pending'); const current = h.managed.custody.get(h.s.id)!; h.managed.attestCustody(h.s.id, a.id, current.revision, 'Synthetic late exit and all fixture descendants have been inspected.', true); h.runtime.blocked = false; await h.managed.shutdown();
  });
  it.each(['claude', 'codex'] as const)('%s: known turn result survives slow cleanup; ending and attestation unlock custody separately', async provider => {
    const h = serviceFixture(provider); const a = await h.managed.send(h.s.id, { idempotencyKey: 'round2-exact-action', text: 'fixture' }); await h.runtime.begin(); h.runtime.blocked = true; h.runtime.calls[0]!.finish({ state: 'finished' });
    await waitFor(() => h.managed.custody.get(h.s.id)?.state === 'cleanup-pending'); expect(h.s.execution).toBe('finished'); expect(a.delivery).toBe('acknowledged');
    await expect(h.managed.send(h.s.id, { idempotencyKey: 'premature-second-action', text: 'next' })).rejects.toThrow(/Unfinished programs/);
    const r = h.managed.custody.get(h.s.id)!; await h.managed.endCustody(h.s.id, a.id, r.revision, 'explicit-ending-key');
    const current = h.managed.custody.get(h.s.id)!; expect(current.descendants).toBe('unresolved'); h.managed.attestCustody(h.s.id, a.id, current.revision, 'Verified fixture runtime and all descendant writers ended.', true);
    expect(h.s.execution).toBe('finished'); expect(a.delivery).toBe('acknowledged'); expect(h.runtime.endCalls).toBe(1); await h.managed.shutdown();
  });
  it('native-ID snapshot failure retains native identity in independent custody and exposes bounded recovery', async () => {
    const h = serviceFixture('codex'), a = await h.managed.send(h.s.id, { idempotencyKey: 'native-write-fault', text: 'fixture' });
    h.runtime.calls[0]!.sink.process?.(identity); h.runtime.blocked = true;
    vi.spyOn(h.deps.operations, 'save').mockImplementation(() => { throw Error('snapshot failed'); });
    expect(() => h.runtime.calls[0]!.sink.identified?.('persisted-native')).toThrow('snapshot failed');
    expect(h.managed.custody.get(h.s.id)?.nativeId).toBe('persisted-native'); expect(h.deps.operations.readOnly).toBe(true);
    expect(h.managed.recordUnresolvedQuit().has(a.id)).toBe(true); h.managed.detachForQuit(true);
    vi.restoreAllMocks(); const restart = new ManagedSessions({ ...h.deps, operations: new OrchestrationStore(h.config.dataDir) });
    expect(restart.get(h.s.id).binding.nativeId).toBe('persisted-native'); await expect(restart.interrupt(h.s.id)).rejects.toMatchObject({ code: 'CONFLICT' });
    const r = restart.custody.get(h.s.id)!; const observed = await restart.inspectCustody(h.s.id, a.id, r.revision); restart.attestCustody(h.s.id, a.id, observed.revision, 'Independent fixture inspection confirms no remaining scoped writers.', true);
    restart.verdict(h.s.id, a.id, 'not-delivered', 'Synthetic pre-input refusal verified.'); expect(restart.get(h.s.id).execution).toBe('interrupted'); await restart.shutdown();
    const second = new ManagedSessions({ ...h.deps, operations: new OrchestrationStore(h.config.dataDir) }); expect(second.get(h.s.id).recovery?.source).toBe('user'); expect(second.custody.get(h.s.id)?.state).toBe('attested'); await second.shutdown();
    for (const name of ['idleTimers', 'watchdogs'] as const) for (const timer of (h.managed as any)[name].values()) clearTimeout(timer); clearTimeout((h.managed as any).flushTimer);
  });
  it('an attested custody record is the verdict at the next start: no second answer is asked (2026-11-04)', async () => {
    const h = serviceFixture('codex'), a = await h.managed.send(h.s.id, { idempotencyKey: 'attest-is-verdict', text: 'fixture' });
    h.runtime.calls[0]!.sink.process?.(identity); h.runtime.blocked = true;
    expect(h.managed.recordUnresolvedQuit().has(a.id)).toBe(true); h.managed.detachForQuit(true);
    const restart = new ManagedSessions({ ...h.deps, operations: new OrchestrationStore(h.config.dataDir) });
    expect(restart.get(h.s.id).execution).toBe('unknown');
    const r = restart.custody.get(h.s.id)!; const observed = await restart.inspectCustody(h.s.id, a.id, r.revision);
    restart.attestCustody(h.s.id, a.id, observed.revision, 'Confirmed bug for the exit task; nothing of this turn is running.', true);
    await restart.shutdown();
    const second = new ManagedSessions({ ...h.deps, operations: new OrchestrationStore(h.config.dataDir) });
    expect(second.get(h.s.id)).toMatchObject({ execution: 'interrupted', recovery: { source: 'user', actionId: a.id, verdict: expect.stringMatching(/^attested: Confirmed bug/) } });
    expect(second.get(h.s.id).activeAction).toBeUndefined();
    await second.shutdown();
    for (const name of ['idleTimers', 'watchdogs'] as const) for (const timer of (h.managed as any)[name].values()) clearTimeout(timer); clearTimeout((h.managed as any).flushTimer);
  });

});
